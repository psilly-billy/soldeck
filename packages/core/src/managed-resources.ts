import { normalizeServiceDomain } from './service-domains';
import type { ServiceAdoptionSummary, ServiceManagementCapabilities } from './resource-adoption';
import type { ManageableResourceType } from './external-resources';
import type { BucketSpec, DatabaseSpec, JobSpec, SecretMetadata } from './managed-extras';
import type { ProtectionTier } from './applications';
import type { CloudSqlInstanceDeletion } from './database-deletion';
import type { TopicSpec } from './topics';
import type { AlertSpec } from './alerts';
import { parseServiceFirewall, type ServiceFirewall } from './service-firewall';
import { parseServiceCdn, type ServiceCdn } from './service-cdn';

/**
 * Every kind Soldeck creates in an environment. Topics and alerts are not among the kinds discovery
 * lists and compares (`MANAGEABLE_RESOURCE_TYPES`): Soldeck neither lists nor adopts ones it did not create.
 */
export type ManagedResourceType = ManageableResourceType | 'topic' | 'alert';
export type ComputeDriver = 'cloud_run';
export const cpuPresets = ['1', '2', '4', '8'] as const;
export const memoryPresets = ['512Mi', '1Gi', '2Gi', '4Gi', '8Gi', '16Gi', '32Gi'] as const;
export type CpuPreset = typeof cpuPresets[number];
export type MemoryPreset = typeof memoryPresets[number];

/**
 * The fewest CPUs each memory size runs with. Cloud Run's table
 * (https://docs.cloud.google.com/run/docs/configuring/services/cpu, the same for jobs): 1 CPU up to
 * 4 GiB, 2 up to 8 GiB, 4 up to 16 GiB, 6 up to 24 GiB, 8 up to 32 GiB. Soldeck offers no 6, so
 * 32 GiB needs 8. 4 GiB with 1 CPU is Soldeck's own refusal, kept so every saved size stays valid:
 * one CPU rarely makes use of that much memory, and 2 CPUs is the sensible pair.
 */
const MIN_CPU_FOR_MEMORY: Record<MemoryPreset, CpuPreset> = {
  '512Mi': '1', '1Gi': '1', '2Gi': '1', '4Gi': '2', '8Gi': '2', '16Gi': '4', '32Gi': '8',
};
/** The least memory each CPU count runs with: Cloud Run asks at least 2 GiB for 4 CPUs and 4 GiB for 6 or 8. */
const MIN_MEMORY_FOR_CPU: Record<CpuPreset, MemoryPreset> = { 1: '512Mi', 2: '512Mi', 4: '2Gi', 8: '4Gi' };

/** A memory preset as people read it: 512 MiB, 4 GiB. */
export function memoryPresetLabel(memory: MemoryPreset): string {
  return memory.replace(/(Mi|Gi)$/, ' $1B');
}

function cpuWords(cpu: CpuPreset): string {
  return cpu === '1' ? '1 CPU' : `${cpu} CPUs`;
}

/**
 * Why Cloud Run (or Soldeck) would refuse this CPU and memory pair, naming what to choose instead,
 * or null. The one rule for services and jobs, so the form, the parsers, the agent and the
 * OpenTofu module never disagree.
 */
export function cpuMemoryProblem(cpuPreset: CpuPreset, memoryPreset: MemoryPreset): string | null {
  const neededCpu = MIN_CPU_FOR_MEMORY[memoryPreset];
  if (Number(cpuPreset) < Number(neededCpu)) {
    return `${memoryPresetLabel(memoryPreset)} of memory needs at least ${cpuWords(neededCpu)}. `
      + `Choose ${cpuWords(neededCpu)} or more, or less memory.`;
  }
  const neededMemory = MIN_MEMORY_FOR_CPU[cpuPreset];
  if (memoryPresets.indexOf(memoryPreset) < memoryPresets.indexOf(neededMemory)) {
    return `${cpuWords(cpuPreset)} need at least ${memoryPresetLabel(neededMemory)} of memory. `
      + `Choose ${memoryPresetLabel(neededMemory)} or more, or fewer CPUs.`;
  }
  return null;
}

/** The memory sizes allowed with this CPU count, smallest first. */
export function memoryPresetsFor(cpuPreset: CpuPreset): readonly MemoryPreset[] {
  return memoryPresets.filter(memory => cpuMemoryProblem(cpuPreset, memory) === null);
}

/**
 * The CPU and memory of a Service or Job request, or a refusal that says what to choose. Both
 * parsers use it, so a size refused for one is refused for the other.
 */
export function parseCpuMemory(cpuPreset: unknown, memoryPreset: unknown): { cpuPreset: CpuPreset; memoryPreset: MemoryPreset } {
  const cpu = cpuPresets.find(value => value === cpuPreset);
  if (!cpu) throw new InvalidManagedResource(`Choose ${cpuPresets.slice(0, -1).join(', ')} or ${cpuPresets.at(-1)} CPUs.`);
  const memory = memoryPresets.find(value => value === memoryPreset);
  if (!memory) throw new InvalidManagedResource(`Choose a memory size of ${memoryPresets.slice(0, -1).join(', ')} or ${memoryPresets.at(-1)}.`);
  const problem = cpuMemoryProblem(cpu, memory);
  if (problem) throw new InvalidManagedResource(problem);
  return { cpuPreset: cpu, memoryPreset: memory };
}

export interface ServiceSpec {
  externalDatabaseIds?: string[];
  name: string;
  port: number;
  cpuPreset: typeof cpuPresets[number];
  memoryPreset: typeof memoryPresets[number];
  maxConcurrency?: number;
  requestTimeoutSeconds?: number;
  minInstances: number;
  maxInstances: number;
  ingress: 'public' | 'private';
  /**
   * Anyone on the internet may call the service without signing in: Soldeck grants `allUsers`
   * the Cloud Run invoker role on it. Only valid with public ingress. Missing means false, so
   * specs stored before this field existed keep their access unchanged.
   */
  allowUnauthenticated?: boolean;
  /**
   * Plain environment variables Soldeck sets on the service, in order. Missing means none. They are
   * not secrets: use a bound Secret for anything sensitive. Soldeck manages only the variables it
   * set; a variable set outside Soldeck (Cloud Console, gcloud) is kept as it is.
   */
  env?: WorkloadEnvVar[];
  /**
   * Services in the same Environment that may call this one, by name, sorted. Soldeck grants each
   * one's service account the Cloud Run invoker role on this service only, and gives each one this
   * service's address in `serviceUrlEnvVarName(this name)`. Missing means none. When this service
   * is Internal, each caller is also attached to the environment's private network, which reaches
   * the run.app address through Private Google Access (private-service-calls.ts).
   */
  invokers?: string[];
  /**
   * Variables, by name, sorted, in which Soldeck gives the service its own address: its
   * deterministic run.app URL, `https://<name>-<project number>.<region>.run.app`, known before the
   * service exists (https://docs.cloud.google.com/run/docs/triggering/https-request#deterministic).
   * Missing means none. Not in the service form: a Blueprint sets it (n8n reads its
   * public address from N8N_WEBHOOK_URL and N8N_EDITOR_BASE_URL). A save that leaves it out keeps
   * the stored names (`withKeptOwnUrlEnv`); a plain variable may not take one of these names.
   */
  ownUrlEnv?: string[];
  /**
   * CPU stays allocated while an instance runs, also between requests (Cloud Run instance-based
   * billing). Missing means false: CPU only while a request is handled (request-based billing), as
   * every service had before this field existed. Apps that work in the background, such as n8n,
   * need it: without it their timers and database connections stall between requests.
   */
  cpuAlwaysAllocated?: boolean;
  /**
   * The service answers only through its domains: Cloud Run accepts internal traffic and traffic
   * from a load balancer, so the run.app address refuses requests from the internet. Missing means
   * false. Needs at least one domain and no `invokers`: a caller is given the run.app address,
   * which would stop answering it. A save that leaves `domains` out keeps this with them.
   */
  domainsOnly?: boolean;
  /**
   * Domains the environment's HTTPS load balancer serves for this service: lowercase host names,
   * sorted. Missing means none. Any domain in an environment makes Soldeck create one global
   * external Application Load Balancer there (one address, shared by every domain of the
   * environment), with a Google-managed certificate per domain. Needs Authenticated or Public: the
   * load balancer reaches Cloud Run from Google's front end, which an Internal service refuses.
   * Separate from Cloud Run's own domain mappings (service-domains.ts), which are not in the spec.
   */
  domains?: string[];
  /**
   * A Cloud DNS managed zone of the service's project, by name. When set, Soldeck creates the A
   * record of each of `domains` in it, pointing at the load balancer's address. Missing: the person
   * creates the records where the domain's DNS is hosted. Only valid with `domains`.
   */
  dnsZone?: string;
  /**
   * Firewall rules of the service's domains (service-firewall.ts): a Cloud Armor policy on its load
   * balancer backend. Missing means none. Only with `domains`; kept like them by a save that leaves it out.
   */
  firewall?: ServiceFirewall;
  /** Caching on the service's domains (service-cdn.ts). Missing means off. Only with `domains`, Public, and no `firewall`. */
  cdn?: ServiceCdn;
  computeDriver: ComputeDriver;
}

/** How many domains one service may have on the load balancer. */
export const MAX_SERVICE_DOMAINS = 5;
/** How many domains an environment's load balancer serves: Google allows 15 certificates on one HTTPS proxy. */
export const MAX_ENVIRONMENT_DOMAINS = 15;

/** The load balancer domains of a Service spec (its `domains`), or none. */
export function serviceLoadBalancerDomains(spec: unknown): string[] {
  const domains = spec && typeof spec === 'object' ? (spec as { domains?: unknown }).domains : undefined;
  return Array.isArray(domains) ? domains.filter((name): name is string => typeof name === 'string') : [];
}

/** How many services may be allowed to call one service. */
export const MAX_SERVICE_INVOKERS = 20;

/**
 * The variable under which a service that may call `serviceName` gets that service's address,
 * for example `SOLDECK_SERVICE_URL_SHOP_WORKER`. Plain variables may not start with `SOLDECK_`,
 * so it never takes the name of one.
 */
export function serviceUrlEnvVarName(serviceName: string): string {
  return 'SOLDECK_SERVICE_URL_' + serviceName.replace(/-/g, '_').toUpperCase();
}

/** The variables in which a Service spec gets its own address (its `ownUrlEnv`), or none. */
export function serviceOwnUrlEnv(spec: unknown): string[] {
  const names = spec && typeof spec === 'object' ? (spec as { ownUrlEnv?: unknown }).ownUrlEnv : undefined;
  return Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : [];
}

/**
 * The spec a save stores: when the request leaves `ownUrlEnv` out (the service form never sends
 * it), the stored names are kept, so editing the service never drops them. An explicit list, empty
 * included, replaces them. Checked again with the request's variables.
 */
export function withKeptOwnUrlEnv(spec: ServiceSpec, input: unknown, stored: unknown): ServiceSpec {
  const sent = input && typeof input === 'object' && (input as { ownUrlEnv?: unknown }).ownUrlEnv !== undefined;
  const kept = serviceOwnUrlEnv(stored);
  if (sent || !kept.length) return spec;
  return parseServiceSpec({ ...spec, ownUrlEnv: kept });
}

/**
 * The spec a save stores: when the request leaves `domains` out (a deploy, a Blueprint's setup, an
 * older client), the stored domains, their DNS zone and whether the service answers only on them
 * are kept, so only the service form, which always sends them, can take a domain off the load
 * balancer. An explicit list, empty included, replaces them, and `domainsOnly` then comes from the
 * same request. Checked again with the request's other settings, so a save that would make the
 * service Internal while it has a domain, or give callers to a service that answers only on its
 * domains, is refused.
 */
export function withKeptDomains(spec: ServiceSpec, input: unknown, stored: unknown): ServiceSpec {
  const sent = input && typeof input === 'object' && (input as { domains?: unknown }).domains !== undefined;
  const kept = serviceLoadBalancerDomains(stored);
  if (sent || !kept.length) return spec;
  const zone = (stored as { dnsZone?: unknown }).dnsZone;
  return parseServiceSpec({
    ...spec,
    domains: kept,
    ...(typeof zone === 'string' && zone ? { dnsZone: zone } : {}),
    ...(serviceDomainsOnly(stored) ? { domainsOnly: true } : {}),
  });
}

/** The services that may call a Service spec (its `invokers`), or none. */
export function serviceInvokers(spec: unknown): string[] {
  const invokers = spec && typeof spec === 'object' ? (spec as { invokers?: unknown }).invokers : undefined;
  return Array.isArray(invokers) ? invokers.filter((name): name is string => typeof name === 'string') : [];
}

/** One plain environment variable of a Service or Job. */
export interface WorkloadEnvVar {
  name: string;
  value: string;
}

/**
 * A Service or Job spec without its plain environment variables. A plain variable's name or value
 * is never a Secret's id, so code that looks for the Secrets a workload refers to reads this view.
 */
export function withoutPlainEnv(spec: Record<string, unknown>): Record<string, unknown> {
  const { env: _plain, ...rest } = spec;
  return rest;
}

/**
 * A Service or Job spec as the activity log keeps it: plain environment variables by name only.
 * Their values stay in the resource's configuration and are not copied into the log.
 */
export function withEnvNamesOnly(spec: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(spec.env)) return spec;
  return { ...spec, env: spec.env.map(item => (item && typeof item === 'object' ? (item as { name?: unknown }).name : null)) };
}

/** Limits on plain environment variables, shared by Services, Jobs, the form and the server. */
export const WORKLOAD_ENV_LIMITS = {
  maxEnvVars: 100,
  /** Bytes of one environment variable value. */
  maxEnvValueBytes: 32768,
  /**
   * Bytes of all names and values together, counted as the request writes them (`workloadEnvBytes`).
   * Half of the 1 MiB a Service or Job request may be, so the largest valid set always fits with the
   * rest of the settings: what the form and the server accept, the route accepts too.
   */
  maxEnvTotalBytes: 512 * 1024,
} as const;

/**
 * The size of plain environment variables as a request carries them: the bytes of each name and
 * value once written as JSON text. Ordinary text counts one byte per byte; a quote, backslash or line
 * break counts two and another control character six, because that is how JSON writes them.
 */
export function workloadEnvBytes(env: readonly { name: string; value: string }[]): number {
  const encoder = new TextEncoder();
  const written = (text: string) => encoder.encode(JSON.stringify(text)).length - 2;
  return env.reduce((total, variable) => total + written(variable.name) + written(variable.value), 0);
}

/**
 * Why a plain environment variable name cannot be used, or null. Cloud Run's rule (letters,
 * digits and underscores, not starting with a digit) plus the names Cloud Run and Soldeck set.
 */
export function workloadEnvVarNameProblem(name: string): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,254}$/.test(name)) {
    return 'Use environment variable names of letters, numbers and underscores, not starting with a number.';
  }
  const upper = name.toUpperCase();
  if (upper === 'PORT' || upper.startsWith('CLOUD_RUN_') || upper.startsWith('SOLDECK_') ||
      upper.startsWith('X_GOOGLE_') || upper.startsWith('K_')) {
    return `${name} is set by Cloud Run or Soldeck. Choose another name.`;
  }
  return null;
}

/** Plain environment variables from a request, or undefined when there are none. */
export function parseWorkloadEnv(input: unknown): WorkloadEnvVar[] | undefined {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input) || input.length > WORKLOAD_ENV_LIMITS.maxEnvVars) {
    throw new InvalidManagedResource(`Add up to ${WORKLOAD_ENV_LIMITS.maxEnvVars} environment variables.`);
  }
  const seen = new Set<string>();
  const env = input.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new InvalidManagedResource('Enter a name and a value for every environment variable.');
    }
    if (Object.keys(item).some(key => key !== 'name' && key !== 'value')) {
      throw new InvalidManagedResource('Environment variables contain an unknown field.');
    }
    const { name, value } = item as { name?: unknown; value?: unknown };
    if (typeof name !== 'string') throw new InvalidManagedResource('Enter a name for every environment variable.');
    const problem = workloadEnvVarNameProblem(name);
    if (problem) throw new InvalidManagedResource(problem);
    if (seen.has(name)) throw new InvalidManagedResource(`The environment variable ${name} is listed twice.`);
    seen.add(name);
    if (typeof value !== 'string' || value.includes('\0') ||
        new TextEncoder().encode(value).length > WORKLOAD_ENV_LIMITS.maxEnvValueBytes) {
      throw new InvalidManagedResource(`Enter an environment variable value of up to ${WORKLOAD_ENV_LIMITS.maxEnvValueBytes / 1024} KiB.`);
    }
    return { name, value };
  });
  if (workloadEnvBytes(env) > WORKLOAD_ENV_LIMITS.maxEnvTotalBytes) {
    throw new InvalidManagedResource(`All environment variables together can be at most ${WORKLOAD_ENV_LIMITS.maxEnvTotalBytes / 1024} KiB. `
      + 'Make some values shorter, or keep a large value in a Secret.');
  }
  return env.length ? env : undefined;
}

/**
 * "Who can reach it", the one access choice for a Service, mapped onto its spec fields:
 * - internal: internal-only ingress (`ingress: 'private'`);
 * - authenticated: all ingress, callers need Google Cloud permission to call it (`ingress: 'public'`);
 * - public: all ingress and `allUsers` may call it (`ingress: 'public'`, `allowUnauthenticated: true`).
 */
export type ServiceExposure = 'internal' | 'authenticated' | 'public';

/** The default for every new service: a reachable URL that still needs Google sign-in. */
export const DEFAULT_SERVICE_EXPOSURE: ServiceExposure = 'authenticated';

/** The statement a user confirms before a service becomes Public. */
export const PUBLIC_ACCESS_STATEMENT = 'Anyone on the internet can open this service without signing in.';

/** The exposure of a stored or submitted Service spec, or null when its ingress is unknown. */
export function serviceExposure(spec: unknown): ServiceExposure | null {
  if (!spec || typeof spec !== 'object') return null;
  const { ingress, allowUnauthenticated } = spec as { ingress?: unknown; allowUnauthenticated?: unknown };
  if (ingress === 'private') return 'internal';
  if (ingress === 'public') return allowUnauthenticated === true ? 'public' : 'authenticated';
  return null;
}

/** The Service spec fields for an exposure. */
export function exposureServiceFields(exposure: ServiceExposure): Pick<ServiceSpec, 'ingress' | 'allowUnauthenticated'> {
  if (exposure === 'internal') return { ingress: 'private' };
  if (exposure === 'authenticated') return { ingress: 'public' };
  return { ingress: 'public', allowUnauthenticated: true };
}

/**
 * Server-side guard for turning Public on (a new Public service, or an existing service that was
 * not Public): the request must carry `confirmPublicAccess: true`, which the UI sends after the
 * user confirms PUBLIC_ACCESS_STATEMENT. Keeping a Public service Public, or turning Public off,
 * needs nothing. Whether the account may grant allUsers the invoker role is Google's call.
 */
export function authorizePublicAccess(change: {
  wasPublic: boolean;
  isPublic: boolean;
  confirmPublicAccess: unknown;
}): void {
  if (!change.isPublic || change.wasPublic) return;
  if (change.confirmPublicAccess !== true) {
    throw new InvalidConfirmationError(
      'Confirm that anyone on the internet can open this service without signing in before making it Public.');
  }
}

/** Fields needed to map the last applied configuration without exposing the full spec. */
export interface AppliedResourceTopology {
  boundWorkloads?: string[];
  externalDatabaseIds?: string[];
  hasValue?: boolean;
  version?: string;
  /** A Secret's chosen variable names as applied: bound workload name to variable name. */
  variables?: Record<string, string>;
  schedule?: string;
  readReplicas?: { name: string; region?: string }[];
}

export interface ManagedResource {
  adoption?: ServiceAdoptionSummary;
  releasedAt?: string | null;
  capabilities?: ServiceManagementCapabilities;
  id: string;
  organizationId: string;
  environmentId: string;
  resourceType: ManagedResourceType;
  name: string;
  computeDriver: ComputeDriver | null;
  spec: Record<string, unknown>;
  /**
   * Last successfully applied settings (what runs in Google Cloud now). The environment's list sends them for
   * databases (safe edit boundaries), services and jobs (the Resources row); `spec` holds the desired settings.
   */
  appliedSpec?: Record<string, unknown> | null;
  /** Null means no applied resource is recorded. */
  appliedTopology?: AppliedResourceTopology | null;
  status: 'pending' | 'healthy' | 'failed';
  consoleUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StructuralChangeDiff {
  toAdd: number;
  toChange: number;
  toDestroy: number;
}

export interface StructuralChange {
  id: string;
  organizationId: string;
  environmentId: string;
  resourceId: string;
  action: 'plan_apply' | 'destroy';
  /** `discarded`: someone chose not to apply it while it waited; nothing of it reached Google Cloud. */
  status: 'draft' | 'planning' | 'awaiting_confirmation' | 'applying' | 'succeeded' | 'failed' | 'recovery_required' | 'discarded';
  diffSummary: StructuralChangeDiff | null;
  planOutput: string | null;
  confirmedAt: string | null;
  errorMessage: string | null;
  recoveryReason?: string | null;
  heldForDatabaseCutover?: boolean;
  /**
   * Waiting for approval of the project setup this change needs before its preview can be made
   * (Soldeck's records bucket). `planOutput` says what approving it creates; nothing was planned yet.
   */
  awaitingSetup?: boolean;
  /**
   * While the change waits: the token of exactly the step the page shows (the records-bucket setup
   * or the preview of the change). Approving or discarding sends it back; a new preview gets a new one.
   */
  previewToken?: string | null;
  /**
   * The image the setup of a new service deploys once it is applied, and what became of it. Null
   * when the change carries no image (every change of a service that is already set up).
   */
  firstImage?: StructuralChangeFirstImage | null;
  createdAt: string;
  completedAt: string | null;
}

/**
 * What became of the image a set-up change carries:
 * `waiting` until the setup ends, `deployed` once the deploy was queued, `kept` when the setup failed
 * before anything reached Google Cloud (trying the setup again deploys it), `handed_on` when a later
 * try took it over, `incomplete` when the setup reached Google Cloud but did not finish (the image is
 * not deployed), `replaced` when a later change of the service does not carry it, `discarded` with
 * the change.
 */
export type FirstImageOutcome = 'waiting' | 'deployed' | 'kept' | 'handed_on' | 'incomplete' | 'replaced' | 'discarded';

/** `StructuralChange.firstImage`: the image, whether it gets all traffic, and its outcome. */
export interface StructuralChangeFirstImage {
  /** The pinned image (by digest). */
  image: string;
  /** The tag the user gave, resolved to `image` when the service was asked for; absent for a digest. */
  imageReference?: string;
  promote: boolean;
  outcome: FirstImageOutcome;
}

/** What an approval names: the step shown on the page, and the token that came with it. */
export interface ChangeApproval {
  /** `records_bucket`: create Soldeck's records bucket, then preview. `change`: apply the previewed change. */
  step: 'records_bucket' | 'change';
  previewToken: string;
  confirmationText?: unknown;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The body of an approval or discard request: `{ step, previewToken, confirmationText? }`. */
export function parseChangeApproval(input: unknown): ChangeApproval {
  const body = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const { step, previewToken, confirmationText } = body;
  if ((step !== 'records_bucket' && step !== 'change') || typeof previewToken !== 'string' || !UUID_PATTERN.test(previewToken)) {
    throw new InvalidConfirmationError('Say which preview you are answering. Refresh the page and review the change again.');
  }
  return { step, previewToken: previewToken.toLowerCase(), ...(confirmationText === undefined ? {} : { confirmationText }) };
}

/**
 * The page answered a preview that is no longer the one waiting: it was approved or discarded
 * already (a second tab, a repeated click), or a new preview replaced it. Nothing was done.
 */
export class StalePreviewError extends Error {}

/**
 * Google Cloud changed after the preview was made, or the preview is too old to apply. Nothing was
 * applied; the change is previewed again.
 */
export class PreviewOutdatedError extends Error {}

/**
 * How long a saved preview may wait before it must be made again: 7 days. Long enough to review a
 * change over a weekend; past it, the saved plan was made from records, a module and a provider that
 * may all have moved on, in ways a check of the live resources at apply cannot see.
 */
/** The first line of a preview made again because the one shown before no longer described Google Cloud. */
export const PREVIEWED_AGAIN_NOTE = 'This is a new preview. The one shown before was not applied:';

export const PREVIEW_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type StructuralRecoveryRequest =
  | {
      action: 'reverify_and_resume';
      confirmationText?: string;
      /**
       * The lock ID (generation) of OpenTofu's lock on the records that the user saw and asked to
       * release first: removed only while the lock is still that one.
       */
      releaseLockId?: string;
    }
  | {
      action: 'abandon_for_replan';
      evidenceRef: string;
      explanation: string;
      backendLockConfirmedFree: true;
      acceptsReplanResponsibility: true;
      confirmationText?: string;
    };

export interface StructuralRecoveryCommand {
  request: StructuralRecoveryRequest;
  actor: string;
}

export interface StructuralStateVersion {
  lineage: string;
  serial: number;
  generation: string;
}

export type StructuralRecoveryResult =
  | {
      outcome: 'resumed';
      nativeName: string;
      state: StructuralStateVersion;
      /** Where the traffic of each service with new settings went (see `ServiceRolloutResult`). */
      serviceRollouts?: ServiceRolloutResult[];
    }
  | {
      outcome: 'abandoned';
      state: StructuralStateVersion | null;
    }
  | {
      /**
       * Nothing runs on the records any more and a fresh plan against Google Cloud proved that part
       * of the change is not done: the change ends as failed, with `message` saying what is left.
       */
      outcome: 'unfinished';
      message: string;
      state: StructuralStateVersion;
    };

export interface StructuralRecoveryAccepted {
  change: StructuralChange;
  recoveryAction: StructuralRecoveryRequest['action'];
}

export class StructuralRecoveryConflictError extends Error {}

export type VerifyStructuralPlanBundle = (
  environment: OpenTofuEnvironment,
  planRef: string,
) => Promise<void>;

export type ChangePlan = StructuralChange;

export type PlannedResource = { id: string } & (
  | { resourceType: 'service'; spec: ServiceSpec }
  | { resourceType: 'database'; spec: DatabaseSpec }
  | { resourceType: 'secret'; spec: SecretMetadata }
  | { resourceType: 'bucket'; spec: BucketSpec }
  | { resourceType: 'job'; spec: JobSpec }
  | { resourceType: 'topic'; spec: TopicSpec }
  | { resourceType: 'alert'; spec: AlertSpec }
);

export interface ResolvedExternalDatabaseBinding {
  id: string;
  projectId: string;
  region: string;
  instanceName: string;
  connectionName: string;
  iamAuthEnabled: boolean;
  connectionMode: 'cloudsql_socket' | 'private_tcp';
  /** Cloud SQL's `databaseVersion` (`POSTGRES_16`, `MYSQL_8_0_31`); it names the engine. Missing means PostgreSQL. */
  databaseVersion?: string;
  privateIp?: string;
  privateNetwork?: string;
}

export interface OpenTofuEnvironment {
  cloudTargetId?: string;
  /**
   * The last applied spec of every database, service, job, secret and bucket (set while planning).
   * Used for Cloud SQL users, the cost lines, and to tell what Soldeck set (variables, database flags,
   * lifecycle rules) from what was set outside it.
   */
  appliedDatabaseWorkloads?: PlannedResource[];
  /**
   * The specs of every apply since the last successful one that did not finish (it failed, its
   * outcome was unknown, or it was abandoned), per database, service, job, secret and bucket (set
   * while planning; `managed_resources.attempted_specs`). Such an apply may have written some of its
   * settings, so what they set counts as Soldeck's, never as set outside Soldeck.
   */
  attemptedSpecs?: PlannedResource[];
  /**
   * When each of those applies ran, per resource (set while planning, from the environment's changes
   * since its last successful one): started (`drift_apply_started_at`), ended (`completed_at`, null
   * while not ended) and its error. A resource such an apply may have made is taken into the records
   * only when Google made it inside these times (opentofu-lost-creates.ts).
   */
  attemptWindows?: { resourceId: string; startedAt: string | null; endedAt: string | null; errorMessage: string | null }[];
  externalDatabaseBindings?: ResolvedExternalDatabaseBinding[];
  externalDatabaseIdentities?: Pick<ResolvedExternalDatabaseBinding, 'id' | 'projectId' | 'region' | 'instanceName'>[];
  changeId: string;
  organizationId: string;
  environmentId: string;
  projectId: string;
  region: string;
  protectionTier?: ProtectionTier;
  resourceId: string;
  action?: StructuralChange['action'];
  /**
   * This install's id. When set, the runner labels resources `soldeck-install=<id>`, refuses to
   * act when the environment's state marker names another install, and writes the marker after a
   * successful apply. Not part of the saved plan's scope.
   */
  installId?: string;
  /** Earlier ids of this same install (a take-over); a marker naming one is still this install's. */
  ownPreviousInstallIds?: string[];
  /**
   * This database's instance of the install and since when objects another database of this
   * install wrote may be replaced. With it the runner refuses when another running copy of this
   * install (same install id, another database) wrote the state marker since. Not part of the
   * saved plan's scope.
   */
  instance?: { instanceId: string; replaceOthersBefore: Date | null };
  /**
   * Warnings the user accepted for this work (migration 051). With `copied_database` the runner
   * goes ahead although the state marker names another install. Not part of the saved plan's scope.
   */
  confirmedOverrides?: readonly string[];
  /**
   * The confirmed backup choice of every Cloud SQL instance this environment may delete. The
   * runner refuses to delete a primary instance that has none. Not part of the saved plan's scope.
   */
  databaseDeletions?: CloudSqlInstanceDeletion[];
  /**
   * The plan is a preview that waits for someone to apply it, so planning must change nothing in
   * Google Cloud: the APIs the change needs are only checked, named in the preview and turned on
   * when the change is applied. Not part of the saved plan's scope.
   */
  previewOnly?: boolean;
  /**
   * Planning may create Soldeck's records bucket in the project when it is missing. False for a
   * waiting change whose setup nobody approved yet: the runner then answers `setupRequired`
   * instead of creating it. Missing means true. Not part of the saved plan's scope.
   */
  mayCreateRecordsBucket?: boolean;
  /**
   * Services of this environment whose automatic promotion is paused (a rollback paused it). A
   * change to their settings gives them a new revision without traffic. Not part of the saved plan's scope.
   */
  pausedServices?: string[];
  /** The environment and its application as people name them, for the text of its alerts. Not part of the saved plan's scope. */
  environmentLabel?: { environment: string; application: string };
}

export interface OpenTofuPlan {
  /** Durable reference to the exact saved plan. Keep its contents out of the API. Empty with `setupRequired`. */
  planRef: string;
  planOutput: string;
  diffSummary: StructuralChangeDiff;
  /**
   * Nothing was planned: the project has no records bucket yet and planning was not allowed to
   * create it. `planOutput` says what approving the setup will create.
   */
  setupRequired?: boolean;
  /**
   * Settings changed outside Soldeck (Cloud Console, gcloud) that this plan would undo or remove,
   * one plain sentence each. Also in `planOutput`. Empty or missing means none. A plan with any
   * waits for approval in every environment (`OUTSIDE_CHANGES_REVIEW_NOTE`).
   */
  outsideChanges?: string[];
  /**
   * What an earlier change that failed, stopped or was abandoned left in Google Cloud and this plan
   * deletes or sets back, one plain sentence each. Also in `planOutput`. A plan with any waits for
   * approval in every environment (`UNFINISHED_CHANGES_REVIEW_NOTE`).
   */
  unfinishedChanges?: string[];
}

/**
 * A line of the preview of a change that deletes or sets back what an earlier change that did not
 * finish left in Google Cloud. Such a change waits for approval in every environment.
 */
export const UNFINISHED_CHANGES_REVIEW_NOTE = 'This change also deletes or sets back what an earlier change that did not finish '
  + 'left in Google Cloud, as said below. It waits for your approval in every environment.';

/**
 * The first line of the preview of a change that sets back or removes something changed outside
 * Soldeck. Such a change waits for approval in every environment, also a Standard one that does not
 * review its changes: nobody who asked for the change could have known it would undo that.
 */
export const OUTSIDE_CHANGES_REVIEW_NOTE = 'This change sets back or removes settings that were changed outside Soldeck, named below. '
  + 'It waits for your approval in every environment, so nothing changed outside Soldeck is undone without you.';

/** Whether a preview is waiting because it undoes something changed outside Soldeck. */
export function undoesOutsideChanges(planOutput: string | null | undefined): boolean {
  return typeof planOutput === 'string' && planOutput.startsWith(OUTSIDE_CHANGES_REVIEW_NOTE);
}

export interface OpenTofuExecutionPort {
  planEnvironment(environment: OpenTofuEnvironment, resources: readonly PlannedResource[]): Promise<OpenTofuPlan>;
  /** Apply the saved plan. Repeated calls for a change must return the same result after success. */
  applyEnvironment(environment: OpenTofuEnvironment, planRef: string): Promise<{ nativeName: string; serviceRollouts?: ServiceRolloutResult[] }>;
  /** Verify the saved plan bundle without planning or applying. */
  verifyPlanBundle?: VerifyStructuralPlanBundle;
  /** Reconcile an interrupted apply in recovery_required without replaying tofu apply. */
  reconcileEnvironment?(
    environment: OpenTofuEnvironment,
    planRef: string,
    command: StructuralRecoveryCommand,
  ): Promise<StructuralRecoveryResult>;
}

export class InvalidManagedResource extends Error {}
export class StructuralApplyReconciliationError extends Error {}

/**
 * What happened to the traffic of a service whose settings a change gave a new revision:
 * `moved` (the new revision serves `percent`), `kept` (traffic stays, the sentence says why),
 * `unchanged` (no new revision), `not_ready` (the new revision did not become ready; traffic stays),
 * `not_moved` (the move could not be made or confirmed).
 */
export interface ServiceRolloutResult {
  service: string;
  revision?: string;
  outcome: 'moved' | 'kept' | 'unchanged' | 'not_ready' | 'not_moved';
  percent?: number;
  from?: string[];
  sentence: string;
}

/**
 * The change was applied, but a new revision did not become ready or its traffic move could not be
 * made. Traffic stays where it was (or the message says to check it). Not retried: the message says
 * how to recover.
 */
export class ServiceRolloutIncompleteError extends Error {
  constructor(message: string, readonly results: ServiceRolloutResult[]) {
    super(message);
    this.name = 'ServiceRolloutIncompleteError';
  }
}
export class StructuralApplyOutcomeUnknownError extends Error {
  constructor(
    message: string,
    readonly planRef?: string,
    readonly recoveryReason?: string,
  ) {
    super(message);
    this.name = 'StructuralApplyOutcomeUnknownError';
  }
}
export class ManagedResourceNotFound extends Error {}
export class EnvironmentLockedError extends Error {}
export class ConfirmationRequiredError extends Error {}
export class InvalidConfirmationError extends Error {}

export function parseExternalDatabaseIds(input: unknown): string[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length > 16 ||
      [...input].some(id => typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) ||
      new Set(input).size !== input.length) {
    throw new InvalidManagedResource('Select up to 16 distinct external database UUIDs.');
  }
  return [...input];
}

export function parseServiceSpec(input: unknown): ServiceSpec {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidManagedResource('Provide a Service configuration.');
  }
  const externalDatabaseIds = parseExternalDatabaseIds((input as Partial<ServiceSpec>).externalDatabaseIds);
  const { name, port, cpuPreset, memoryPreset, maxConcurrency, requestTimeoutSeconds, minInstances, maxInstances, ingress, computeDriver = 'cloud_run' } =
    input as Partial<ServiceSpec>;
  if (typeof name !== 'string' || name.trim() !== name || !/^[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(name)) {
    throw new InvalidManagedResource('Use 1 to 48 lowercase letters, numbers or hyphens for the Service name. Start with a letter and end with a letter or number.');
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new InvalidManagedResource('Enter a port between 1 and 65535.');
  }
  const size = parseCpuMemory(cpuPreset, memoryPreset);
  if (typeof minInstances !== 'number' || typeof maxInstances !== 'number' ||
      !Number.isInteger(minInstances) || !Number.isInteger(maxInstances) ||
      minInstances < 0 || maxInstances < 1 || maxInstances > 1000 || minInstances > maxInstances) {
    throw new InvalidManagedResource('Set minimum and maximum instances between 0 and 1000, with a maximum of at least 1.');
  }
  if (maxConcurrency !== undefined && (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 1000)) {
    throw new InvalidManagedResource('Set maximum concurrency between 1 and 1000 requests per instance.');
  }
  if (requestTimeoutSeconds !== undefined && (!Number.isInteger(requestTimeoutSeconds) || requestTimeoutSeconds < 1 || requestTimeoutSeconds > 3600)) {
    throw new InvalidManagedResource('Set request timeout between 1 and 3600 seconds.');
  }
  if ((ingress !== 'public' && ingress !== 'private') || computeDriver !== 'cloud_run') {
    throw new InvalidManagedResource('Choose public or private ingress and the Cloud Run compute driver.');
  }
  const { allowUnauthenticated } = input as Partial<ServiceSpec>;
  const env = parseWorkloadEnv((input as { env?: unknown }).env);
  if (allowUnauthenticated !== undefined && typeof allowUnauthenticated !== 'boolean') {
    throw new InvalidManagedResource('Set allowUnauthenticated to true or false.');
  }
  if (allowUnauthenticated === true && ingress !== 'public') {
    throw new InvalidManagedResource('A Public service must accept traffic from the internet. Choose public ingress, or turn off access without sign-in.');
  }
  const invokers = parseServiceInvokers((input as { invokers?: unknown }).invokers, name);
  const ownUrlEnv = parseOwnUrlEnv((input as { ownUrlEnv?: unknown }).ownUrlEnv, env);
  const { cpuAlwaysAllocated } = input as Partial<ServiceSpec>;
  if (cpuAlwaysAllocated !== undefined && typeof cpuAlwaysAllocated !== 'boolean') {
    throw new InvalidManagedResource('Set cpuAlwaysAllocated to true or false.');
  }
  const domains = parseLoadBalancerDomains((input as { domains?: unknown }).domains, ingress);
  const dnsZone = parseDnsZone((input as { dnsZone?: unknown }).dnsZone, domains);
  const domainsOnly = parseDomainsOnly((input as { domainsOnly?: unknown }).domainsOnly, domains, invokers, ownUrlEnv);
  const firewall = parseServiceFirewall((input as { firewall?: unknown }).firewall, domains);
  const cdn = parseServiceCdn((input as { cdn?: unknown }).cdn, domains, { isPublic: allowUnauthenticated === true, hasFirewall: Boolean(firewall) });
  return {
    ...(externalDatabaseIds === undefined ? {} : { externalDatabaseIds }),
    ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
    ...(requestTimeoutSeconds === undefined ? {} : { requestTimeoutSeconds }),
    name, port, cpuPreset: size.cpuPreset, memoryPreset: size.memoryPreset, minInstances, maxInstances, ingress,
    // Stored only when true, so existing specs and their comparisons are unchanged.
    ...(allowUnauthenticated === true ? { allowUnauthenticated: true } : {}),
    // Stored only when there are some, so specs stored before this field existed compare equal.
    ...(env ? { env } : {}),
    // Stored only when there are some, so specs stored before this field existed compare equal.
    ...(invokers ? { invokers } : {}),
    // Stored only when there are some, so specs stored before this field existed compare equal.
    ...(ownUrlEnv ? { ownUrlEnv } : {}),
    // Stored only when true, so specs stored before this field existed compare equal.
    ...(cpuAlwaysAllocated === true ? { cpuAlwaysAllocated: true } : {}),
    // Stored only when there are some, so specs stored before these fields existed compare equal.
    ...(domains ? { domains } : {}),
    ...(dnsZone ? { dnsZone } : {}),
    // Stored only when true, so specs stored before this field existed compare equal.
    ...(domainsOnly ? { domainsOnly: true } : {}),
    ...(firewall ? { firewall } : {}),
    ...(cdn ? { cdn } : {}),
    computeDriver,
  };
}

/** The message when a service that answers only on its domains would have services that may call it. */
export const DOMAINS_ONLY_WITH_INVOKERS = 'A service that only answers on its domains cannot have services that may call it: '
  + 'they call its run.app address, which would stop answering them. Remove the services that may call it, '
  + 'or turn off answering only on its domains.';

/** The message when a service that answers only on its domains has variables holding its own run.app address. */
export const DOMAINS_ONLY_WITH_OWN_ADDRESS = 'This service gives its own run.app address to itself in a variable '
  + '(its Blueprint set that up), and that address would stop answering from the internet. '
  + 'Leave answering only on its domains turned off for this service.';

/**
 * Whether the service answers only on its domains. It needs a domain to be reachable at all;
 * services that may call it are given its run.app address, which then refuses them; and a service
 * told its own run.app address (`ownUrlEnv`) hands that address to the outside world, as n8n does
 * for its webhooks. All three are refused.
 */
function parseDomainsOnly(
  input: unknown, domains: readonly string[] | undefined, invokers: readonly string[] | undefined, ownUrlEnv: readonly string[] | undefined,
): boolean {
  if (input === undefined || input === null) return false;
  if (typeof input !== 'boolean') throw new InvalidManagedResource('Set domainsOnly to true or false.');
  if (!input) return false;
  if (!domains?.length) throw new InvalidManagedResource('A service that only answers on its domains needs at least one domain.');
  if (invokers?.length) throw new InvalidManagedResource(DOMAINS_ONLY_WITH_INVOKERS);
  if (ownUrlEnv?.length) throw new InvalidManagedResource(DOMAINS_ONLY_WITH_OWN_ADDRESS);
  return true;
}

/** Whether a Service spec answers only on its domains (its `domainsOnly`). */
export function serviceDomainsOnly(spec: unknown): boolean {
  return Boolean(spec && typeof spec === 'object' && (spec as { domainsOnly?: unknown }).domainsOnly === true);
}

/**
 * The domains the load balancer serves for a service: host names as `normalizeServiceDomain` takes
 * them (ASCII, at most 64 characters, which is also the limit of a Google-managed certificate),
 * with a last part that starts with a letter, each once, sorted. Undefined when there are none.
 */
function parseLoadBalancerDomains(input: unknown, ingress: ServiceSpec['ingress']): string[] | undefined {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input) || input.length > MAX_SERVICE_DOMAINS || input.some(item => typeof item !== 'string')) {
    throw new InvalidManagedResource(`List up to ${MAX_SERVICE_DOMAINS} domains for this service.`);
  }
  const domains = [...new Set((input as string[]).map(domain => {
    let name: string;
    try { name = normalizeServiceDomain(domain); } catch { name = ''; }
    if (!name || !/^[a-z]/.test(name.split('.').at(-1)!)) {
      throw new InvalidManagedResource(`"${domain.slice(0, 80)}" is not a domain name Soldeck can use. Use a name such as www.example.com: `
        + 'letters, numbers and hyphens, at most 64 characters. Write a name with other letters in its xn-- form.');
    }
    return name;
  }))].sort();
  if (!domains.length) return undefined;
  if (ingress !== 'public') {
    throw new InvalidManagedResource('A service with a domain must be Authenticated or Public. '
      + 'An Internal service accepts requests only from the project\'s network, so the load balancer could not reach it.');
  }
  return domains;
}

/** The Cloud DNS zone the domains' records go in: a zone name, only with at least one domain. Undefined when not set. */
function parseDnsZone(input: unknown, domains: readonly string[] | undefined): string | undefined {
  if (input === undefined || input === null || input === '') return undefined;
  if (typeof input !== 'string' || !/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(input)) {
    throw new InvalidManagedResource('Enter the name of a Cloud DNS zone in this project: lowercase letters, numbers and hyphens, starting with a letter.');
  }
  if (!domains?.length) throw new InvalidManagedResource('A Cloud DNS zone is only used with a domain. Add a domain or clear the zone.');
  return input;
}

/** How many variables may hold a service's own address. */
export const MAX_OWN_URL_ENV = 10;

/**
 * The variables that get the service's own address: valid names a plain variable could have, each
 * once, sorted, none also set as a plain variable. Undefined when there are none.
 */
function parseOwnUrlEnv(input: unknown, env: readonly WorkloadEnvVar[] | undefined): string[] | undefined {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input) || input.length > MAX_OWN_URL_ENV || input.some(item => typeof item !== 'string')) {
    throw new InvalidManagedResource(`List up to ${MAX_OWN_URL_ENV} variable names that get the service's own address.`);
  }
  const names = [...new Set(input as string[])].sort();
  for (const name of names) {
    const problem = workloadEnvVarNameProblem(name);
    if (problem) throw new InvalidManagedResource(problem);
  }
  const clash = env?.find(variable => names.includes(variable.name));
  if (clash) throw new InvalidManagedResource(ownUrlEnvClash(clash.name));
  return names.length ? names : undefined;
}

/** The message when a plain variable takes the name of a variable Soldeck sets to the service's own address. */
export function ownUrlEnvClash(name: string): string {
  return `Soldeck sets ${name} to this service's own address. Remove the variable ${name} from the environment variables.`;
}

/**
 * The services that may call a service: names of other services, each once, sorted. Undefined when
 * there are none. Any ingress: the callers of an Internal service reach it through the
 * environment's private network (private-service-calls.ts).
 */
function parseServiceInvokers(input: unknown, serviceName: string): string[] | undefined {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input) || input.length > MAX_SERVICE_INVOKERS ||
      input.some(item => typeof item !== 'string' || !/^[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(item))) {
    throw new InvalidManagedResource(`Choose up to ${MAX_SERVICE_INVOKERS} services, by name, that may call this service.`);
  }
  if (input.includes(serviceName)) throw new InvalidManagedResource('A service does not need permission to call itself.');
  const invokers = [...new Set(input as string[])].sort();
  return invokers.length ? invokers : undefined;
}

const PROVISIONING_UNAVAILABLE = 'Provisioning is not available on this worker. Run the worker with Google Cloud access; it keeps OpenTofu state in a bucket inside each connected project.';

export class UnconfiguredOpenTofuExecutionAdapter implements OpenTofuExecutionPort {
  async planEnvironment(): Promise<OpenTofuPlan> {
    throw new Error(PROVISIONING_UNAVAILABLE);
  }

  async applyEnvironment(): Promise<{ nativeName: string }> {
    throw new Error(PROVISIONING_UNAVAILABLE);
  }
}
