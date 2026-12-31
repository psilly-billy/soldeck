import { isUuid } from './applications';

export const GCP_SERVICE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}\.googleapis\.com$/;

const CONNECTION_CHECK_REASON = "Soldeck's connection check needs this API, so the check would fail without it.";

/**
 * APIs Soldeck itself calls in every connected project, with why. Turning one off is allowed: it
 * asks for confirmation first (warning `api_in_use`). Taken from what Soldeck calls as the signed-in
 * account: Service Usage, Resource Manager and IAM, plus the APIs the read-only connection check
 * reports on (`requiredGcpApis`). They share one plain reason.
 */
export const SOLDECK_REQUIRED_APIS: Readonly<Record<string, string>> = {
  'serviceusage.googleapis.com': CONNECTION_CHECK_REASON,
  'cloudresourcemanager.googleapis.com': CONNECTION_CHECK_REASON,
  'iam.googleapis.com': CONNECTION_CHECK_REASON,
  'storage.googleapis.com': CONNECTION_CHECK_REASON,
  'run.googleapis.com': CONNECTION_CHECK_REASON,
  'sqladmin.googleapis.com': CONNECTION_CHECK_REASON,
  'secretmanager.googleapis.com': CONNECTION_CHECK_REASON,
};

/**
 * The APIs the guided setup ("Set up Google Cloud for me") turns on in the project it creates or
 * chooses: the ones the connection check reports as off (`requiredGcpApis`, the same names), in the
 * order they are turned on, with the name shown to the user. Google is asked for every one of them:
 * whether an API needs billing is Google's answer (`billing_required`), never assumed here.
 */
export const SETUP_APIS: ReadonlyArray<{ serviceName: string; label: string }> = [
  { serviceName: 'serviceusage.googleapis.com', label: 'Service Usage' },
  { serviceName: 'cloudresourcemanager.googleapis.com', label: 'Cloud Resource Manager' },
  { serviceName: 'storage.googleapis.com', label: 'Cloud Storage' },
  { serviceName: 'run.googleapis.com', label: 'Cloud Run' },
  { serviceName: 'sqladmin.googleapis.com', label: 'Cloud SQL' },
  { serviceName: 'secretmanager.googleapis.com', label: 'Secret Manager' },
];

export function isSoldeckRequiredApi(serviceName: string): boolean {
  return Object.prototype.hasOwnProperty.call(SOLDECK_REQUIRED_APIS, serviceName);
}

export interface WorkloadCount { services: number; jobs: number }

/**
 * What in one GCP project depends on which API: resources Soldeck manages there (every
 * Environment, every organization) and existing resources it discovered there.
 */
export interface ProjectApiUsage {
  /** Cloud Run services and jobs. */
  workloads: WorkloadCount;
  /** Jobs that run on a schedule (Cloud Scheduler). */
  scheduledJobs: number;
  /** Workloads Soldeck builds from source (Cloud Build). */
  builtFromSource: WorkloadCount;
  /** Workloads whose images live in this project's Artifact Registry (built from source, or deployed from there). */
  registryImages: WorkloadCount;
  databases: number;
  /** Databases on a private network (private services access: Service Networking and a Compute Engine network). */
  privateNetworkDatabases: number;
  /** Services with a domain on their environment's load balancer (Compute Engine). Missing means none. */
  domainServices?: number;
  /** Of those, the services whose DNS records Soldeck keeps in a Cloud DNS zone. Missing means none. */
  dnsZoneServices?: number;
  /** Workloads sending traffic into a VPC network (Direct VPC egress). */
  vpcEgress: WorkloadCount;
  /** Workloads using a Serverless VPC Access connector. */
  vpcConnector: WorkloadCount;
  secrets: number;
  buckets: number;
  /** Pub/Sub topics Soldeck manages. Missing means none. */
  topics?: number;
  /** Alerts Soldeck manages (Cloud Monitoring). Missing means none. */
  alerts?: number;
  /** Cloud Scheduler jobs made outside Soldeck that were found in this project. */
  outsideSchedules?: number;
  /**
   * Resources another Soldeck install manages in this project (labelled `managed-by=soldeck` for an
   * environment this install never had). This install can't see their schedules, builds or
   * networks, so they also lock the APIs those may use.
   */
  otherInstall?: { services: number; jobs: number; databases: number; secrets: number; buckets: number };
  /** Soldeck keeps this project's OpenTofu state in a bucket inside the project. */
  stateBucketInProject: boolean;
  /** The GitHub webhook receiver runs in this project. */
  hostsGithubWebhookReceiver: boolean;
}

function count(value: number, noun: string) {
  return `${value} ${noun}${value === 1 ? '' : 's'}`;
}

/** "2 services and 1 job", or null when there are none. */
function workloadPhrase({ services, jobs }: WorkloadCount) {
  const parts = [services ? count(services, 'service') : '', jobs ? count(jobs, 'job') : ''].filter(Boolean);
  return parts.length ? parts.join(' and ') : null;
}

/** Why something in the project needs each API, one sentence per dependency. */
function usageReasons(usage: ProjectApiUsage): Record<string, string[]> {
  const reasons: Record<string, string[]> = {};
  const add = (serviceName: string, sentence: string | false | null) => {
    if (sentence) (reasons[serviceName] ??= []).push(sentence);
  };
  const workloads = workloadPhrase(usage.workloads);
  const built = workloadPhrase(usage.builtFromSource);
  const images = workloadPhrase(usage.registryImages);
  const egress = workloadPhrase(usage.vpcEgress);
  const connector = workloadPhrase(usage.vpcConnector);
  const receiver = usage.hostsGithubWebhookReceiver;
  add('run.googleapis.com', workloads && `Used by ${workloads} in this project.`);
  add('run.googleapis.com', receiver && "Soldeck's GitHub webhook receiver runs on Cloud Run in this project.");
  add('cloudbuild.googleapis.com', built && `Soldeck builds ${built} in this project from source with Cloud Build.`);
  add('artifactregistry.googleapis.com', images && `Holds the container images of ${images} in this project.`);
  add('sqladmin.googleapis.com', usage.databases > 0 && `Used by ${count(usage.databases, 'database')} in this project.`);
  add('servicenetworking.googleapis.com', usage.privateNetworkDatabases > 0 &&
    `Connects ${count(usage.privateNetworkDatabases, 'database')} in this project to its private network.`);
  add('compute.googleapis.com', usage.privateNetworkDatabases > 0 &&
    `Hosts the private network of ${count(usage.privateNetworkDatabases, 'database')} in this project.`);
  add('compute.googleapis.com', egress && `Carries the VPC traffic of ${egress} in this project.`);
  add('compute.googleapis.com', (usage.domainServices ?? 0) > 0 &&
    `Runs the load balancer that serves the domains of ${count(usage.domainServices ?? 0, 'service')} in this project.`);
  add('dns.googleapis.com', (usage.dnsZoneServices ?? 0) > 0 &&
    `Holds the DNS records of the domains of ${count(usage.dnsZoneServices ?? 0, 'service')} in this project.`);
  add('vpcaccess.googleapis.com', connector && `Used by the VPC connector of ${connector} in this project.`);
  add('secretmanager.googleapis.com', usage.secrets > 0 && `Used by ${count(usage.secrets, 'secret')} in this project.`);
  add('secretmanager.googleapis.com', receiver && "Holds the signing secret of Soldeck's GitHub webhook receiver.");
  add('cloudscheduler.googleapis.com', usage.scheduledJobs > 0 && `Runs the schedule of ${count(usage.scheduledJobs, 'job')} in this project.`);
  add('cloudscheduler.googleapis.com', (usage.outsideSchedules ?? 0) > 0 &&
    `Runs ${count(usage.outsideSchedules ?? 0, 'schedule')} made outside Soldeck in this project.`);
  add('storage.googleapis.com', usage.stateBucketInProject && "Soldeck stores this project's state in Cloud Storage.");
  add('storage.googleapis.com', usage.buckets > 0 && `Used by ${count(usage.buckets, 'bucket')} in this project.`);
  add('pubsub.googleapis.com', receiver && "Carries GitHub pushes from Soldeck's GitHub webhook receiver to Soldeck.");
  add('pubsub.googleapis.com', (usage.topics ?? 0) > 0 && `Used by ${count(usage.topics ?? 0, 'topic')} in this project.`);
  add('monitoring.googleapis.com', (usage.alerts ?? 0) > 0 && `Runs ${count(usage.alerts ?? 0, 'alert')} in this project.`);
  const other = usage.otherInstall;
  if (other) {
    const otherWorkloads = workloadPhrase(other);
    const by = 'managed by another Soldeck install';
    add('run.googleapis.com', otherWorkloads && `Used by ${otherWorkloads} ${by} in this project.`);
    add('cloudbuild.googleapis.com', otherWorkloads && `May build ${otherWorkloads} ${by} in this project.`);
    add('artifactregistry.googleapis.com', otherWorkloads && `May hold the container images of ${otherWorkloads} ${by} in this project.`);
    add('cloudscheduler.googleapis.com', other.jobs > 0 && `May run the schedule of ${count(other.jobs, 'job')} ${by} in this project.`);
    add('sqladmin.googleapis.com', other.databases > 0 && `Used by ${count(other.databases, 'database')} ${by} in this project.`);
    add('servicenetworking.googleapis.com', other.databases > 0 &&
      `May connect ${count(other.databases, 'database')} ${by} in this project to a private network.`);
    add('compute.googleapis.com', (other.databases > 0 || Boolean(otherWorkloads)) &&
      `May carry the private network of resources ${by} in this project.`);
    add('vpcaccess.googleapis.com', otherWorkloads && `May connect ${otherWorkloads} ${by} in this project to a VPC network.`);
    add('secretmanager.googleapis.com', other.secrets > 0 && `Used by ${count(other.secrets, 'secret')} ${by} in this project.`);
    add('storage.googleapis.com', other.buckets > 0 && `Used by ${count(other.buckets, 'bucket')} ${by} in this project.`);
  }
  return reasons;
}

/**
 * Every API whose Disable asks for confirmation first (warning `api_in_use`) in this project, with
 * the reason shown to the user: what in the project uses it, else why Soldeck itself needs it.
 */
export function projectApiLocks(usage: ProjectApiUsage): Record<string, string> {
  const locks: Record<string, string> = {};
  for (const [serviceName, sentences] of Object.entries(usageReasons(usage))) locks[serviceName] = sentences.join(' ');
  for (const [serviceName, reason] of Object.entries(SOLDECK_REQUIRED_APIS)) locks[serviceName] ??= reason;
  return locks;
}

export type ProtectedApiConfirmation = { environmentId: string; confirmationText: string };
export type ProjectApiService = { serviceName: string; title: string; state: 'ENABLED' };
export type ProjectApis = {
  cloudTargetId: string;
  projectId: string;
  services: ProjectApiService[];
  complete: boolean;
  protectedEnvironments: Array<{ id: string; name: string }>;
  /**
   * API service name → what uses it (`projectApiLocks`). Disabling one of these is allowed after a
   * confirmation (warning `api_in_use` with this text); nothing is locked.
   */
  locks: Record<string, string>;
};

type ServiceUsageMutation = { status: 'succeeded' | 'pending' | 'unknown'; operationName?: string };
export type ApiMutationResult = ServiceUsageMutation & { serviceName: string; correlationId: string };

/**
 * - `terms_not_accepted`: Google turns no API on until the account accepted the Google Cloud Terms
 *   of Service, once, on Google's page (`details.termsUrl`).
 * - `billing_required`: Google turns this API on only in a project with a billing account.
 */
export type ApiErrorCode = 'invalid_request' | 'service_usage_disabled' | 'permission_denied' |
  'failed_precondition' | 'target_disconnected' | 'not_found' | 'terms_not_accepted' | 'billing_required' | 'provider_error';

export class ProjectApiError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    readonly status: number,
    message: string,
    readonly details?: {
      serviceName?: string;
      projectId?: string;
      requiredPermission?: string;
      recommendedRole?: string;
      gcloudCommand?: string;
      dependentServices?: string[];
      /** Google's page for accepting its terms, for `terms_not_accepted`. */
      termsUrl?: string;
      /** The terms Google names (`cloud` for Google Cloud's), for `terms_not_accepted`, when it names them. */
      tosId?: string;
    },
  ) {
    super(message);
    this.name = 'ProjectApiError';
  }
}

function invalid(message: string): never {
  throw new ProjectApiError('invalid_request', 400, message);
}

function object(input: unknown, keys: string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !keys.includes(key))) invalid('Unexpected request fields.');
  return input as Record<string, unknown>;
}

function parseRequest(input: unknown, disable: boolean) {
  // Never `disableDependentServices`: Google then refuses while an enabled API depends on this one.
  const keys = ['serviceName', 'protectedEnvironmentConfirmations'];
  if (disable) keys.push('serviceNameConfirmation');
  const body = object(input, keys);
  const { serviceName, protectedEnvironmentConfirmations: confirmations } = body;
  if (typeof serviceName !== 'string' || !GCP_SERVICE_NAME_PATTERN.test(serviceName) || serviceName.trim() !== serviceName) {
    invalid('Enter a valid Google Cloud service name.');
  }
  if (disable && body.serviceNameConfirmation !== serviceName) invalid('Confirm the exact service name.');
  if (confirmations === undefined) return { serviceName };
  if (!Array.isArray(confirmations)) invalid('Enter Protected Environment confirmations as an array.');
  const seen = new Set<string>();
  const protectedEnvironmentConfirmations = confirmations.map(value => {
    const { environmentId, confirmationText } = object(value, ['environmentId', 'confirmationText']);
    if (!isUuid(environmentId) || typeof confirmationText !== 'string' || !confirmationText.trim()) {
      invalid('Enter a valid Protected Environment ID and confirmation text.');
    }
    const id = environmentId.toLowerCase();
    if (seen.has(id)) invalid('Each Protected Environment can be confirmed once.');
    seen.add(id);
    return { environmentId: id, confirmationText };
  });
  return { serviceName, protectedEnvironmentConfirmations };
}

export function parseEnableApiRequest(input: unknown) {
  return parseRequest(input, false);
}

export function parseDisableApiRequest(input: unknown) {
  const parsed = parseRequest(input, true);
  return { ...parsed, serviceNameConfirmation: parsed.serviceName };
}

export interface ServiceUsagePort {
  listEnabledServices(projectId: string, signal?: AbortSignal): Promise<{ services: ProjectApiService[]; complete: boolean }>;
  enableService(projectId: string, serviceName: string, signal?: AbortSignal): Promise<ServiceUsageMutation>;
  /** Always with `disableDependentServices: false`: Google Cloud refuses while an enabled API depends on it. */
  disableService(projectId: string, serviceName: string, signal?: AbortSignal): Promise<ServiceUsageMutation>;
}
