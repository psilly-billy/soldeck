/**
 * "Copy to another environment": take a service Soldeck manages in one environment (its running
 * image and the settings that mean the same thing everywhere) and fill in the usual forms of
 * another environment with them. Nothing here writes: the person still saves the service form and
 * the image deploy themselves, so the target's preview, approval, permissions and Protected
 * confirmations apply unchanged (docs/adr/0034).
 *
 * This file holds the pure parts: which settings are portable, how two services differ, the name
 * the copy gets, and what is said about everything that is not copied. The database reads are in
 * packages/db/src/service-copy.ts.
 */
import { serviceExposure, type ServiceExposure, type WorkloadEnvVar } from './managed-resources';

/** The action's name on every screen. "Promote" already means moving traffic to a revision, and a replica to a primary. */
export const COPY_SERVICE_LABEL = 'Copy to another environment';

/**
 * The settings that describe how the container runs and who can reach it. They mean the same in
 * every environment, unlike a domain, a bound secret or a caller list, which name things of one
 * environment.
 */
export interface PortableServiceSettings {
  port: number;
  cpuPreset: string;
  memoryPreset: string;
  /** Missing means Cloud Run's own default. */
  maxConcurrency?: number;
  /** Missing means Cloud Run's own default. */
  requestTimeoutSeconds?: number;
  cpuAlwaysAllocated: boolean;
  minInstances: number;
  maxInstances: number;
  exposure: ServiceExposure;
}

/** One portable setting that differs between the source and the target service. */
export interface ServiceCopyDifference {
  setting: PortableSettingKey;
  label: string;
  /** The value in the target now, in words. */
  current: string;
  /** The value after the copy, in words. */
  next: string;
}

export type PortableSettingKey = keyof PortableServiceSettings;

const EXPOSURE_LABELS: Record<ServiceExposure, string> = {
  internal: 'Internal',
  authenticated: 'Authenticated',
  public: 'Public',
};

const CLOUD_RUN_DEFAULT = 'Cloud Run default';

/** Every portable setting, in the order the screens list them, with how its value reads. */
const PORTABLE_SETTINGS: readonly { key: PortableSettingKey; label: string; show: (settings: PortableServiceSettings) => string }[] = [
  { key: 'port', label: 'Port', show: settings => String(settings.port) },
  { key: 'cpuPreset', label: 'CPU', show: settings => settings.cpuPreset },
  { key: 'memoryPreset', label: 'Memory', show: settings => settings.memoryPreset },
  { key: 'maxConcurrency', label: 'Maximum concurrency', show: settings => settings.maxConcurrency?.toString() ?? CLOUD_RUN_DEFAULT },
  { key: 'requestTimeoutSeconds', label: 'Request timeout',
    show: settings => (settings.requestTimeoutSeconds === undefined ? CLOUD_RUN_DEFAULT : `${settings.requestTimeoutSeconds} seconds`) },
  { key: 'cpuAlwaysAllocated', label: 'CPU always allocated', show: settings => (settings.cpuAlwaysAllocated ? 'On' : 'Off') },
  { key: 'minInstances', label: 'Minimum instances', show: settings => String(settings.minInstances) },
  { key: 'maxInstances', label: 'Maximum instances', show: settings => String(settings.maxInstances) },
  { key: 'exposure', label: 'Who can reach it', show: settings => EXPOSURE_LABELS[settings.exposure] },
];

/** The labels of the settings a copy carries, for the summary of a new service. */
export const PORTABLE_SETTING_LABELS: readonly string[] = PORTABLE_SETTINGS.map(setting => setting.label);

const whole = (value: unknown): number | undefined => (typeof value === 'number' && Number.isInteger(value) ? value : undefined);

/** The portable settings of a stored Service spec, or null when the spec is not a complete service (it was never saved by the form). */
export function portableServiceSettings(spec: unknown): PortableServiceSettings | null {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const record = spec as Record<string, unknown>;
  const exposure = serviceExposure(record);
  const port = whole(record.port);
  const minInstances = whole(record.minInstances);
  const maxInstances = whole(record.maxInstances);
  if (!exposure || port === undefined || minInstances === undefined || maxInstances === undefined
    || typeof record.cpuPreset !== 'string' || typeof record.memoryPreset !== 'string') return null;
  const maxConcurrency = whole(record.maxConcurrency);
  const requestTimeoutSeconds = whole(record.requestTimeoutSeconds);
  return {
    port, cpuPreset: record.cpuPreset, memoryPreset: record.memoryPreset,
    ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
    ...(requestTimeoutSeconds === undefined ? {} : { requestTimeoutSeconds }),
    cpuAlwaysAllocated: record.cpuAlwaysAllocated === true,
    minInstances, maxInstances, exposure,
  };
}

/** Each portable setting with its value in words, for the summary of a new service. */
export function portableSettingRows(settings: PortableServiceSettings): { setting: PortableSettingKey; label: string; value: string }[] {
  return PORTABLE_SETTINGS.map(({ key, label, show }) => ({ setting: key, label, value: show(settings) }));
}

/** The portable settings whose value in `target` is not the one in `source`, in screen order. */
export function serviceCopyDifferences(source: PortableServiceSettings, target: PortableServiceSettings): ServiceCopyDifference[] {
  return PORTABLE_SETTINGS.flatMap(({ key, label, show }) => (source[key] === target[key]
    ? [] : [{ setting: key, label, current: show(target), next: show(source) }]));
}

/**
 * The target service's own spec with only the portable settings replaced by the source's. Its
 * name, variables, domains, firewall rules, caching, callers and everything else bound to its
 * environment stay exactly as they are: those name things that exist only there.
 */
export function withPortableSettings(targetSpec: Record<string, unknown>, settings: PortableServiceSettings): Record<string, unknown> {
  const {
    port: _port, cpuPreset: _cpu, memoryPreset: _memory, maxConcurrency: _concurrency, requestTimeoutSeconds: _timeout,
    cpuAlwaysAllocated: _always, minInstances: _min, maxInstances: _max, ingress: _ingress, allowUnauthenticated: _public, ...kept
  } = targetSpec;
  return { ...kept, ...portableSpecFields(settings) };
}

/** The portable settings as Service spec fields. Optional ones are left out when unset, as the service form stores them. */
function portableSpecFields(settings: PortableServiceSettings): Record<string, unknown> {
  return {
    port: settings.port, cpuPreset: settings.cpuPreset, memoryPreset: settings.memoryPreset,
    ...(settings.maxConcurrency === undefined ? {} : { maxConcurrency: settings.maxConcurrency }),
    ...(settings.requestTimeoutSeconds === undefined ? {} : { requestTimeoutSeconds: settings.requestTimeoutSeconds }),
    ...(settings.cpuAlwaysAllocated ? { cpuAlwaysAllocated: true } : {}),
    minInstances: settings.minInstances, maxInstances: settings.maxInstances,
    ingress: settings.exposure === 'internal' ? 'private' : 'public',
    ...(settings.exposure === 'public' ? { allowUnauthenticated: true } : {}),
  };
}

/**
 * The spec a new service starts from in the target: the portable settings and the source's plain
 * variables. A new service has no variables of its own yet, so the source's are the useful start;
 * the person sees and edits every value in the form before anything is created.
 */
export function newServiceCopySpec(name: string, settings: PortableServiceSettings, env: readonly WorkloadEnvVar[]): Record<string, unknown> {
  return {
    name, ...portableSpecFields(settings), computeDriver: 'cloud_run',
    ...(env.length ? { env: env.map(variable => ({ name: variable.name, value: variable.value })) } : {}),
  };
}

/** The plain variables of a stored Service spec. */
export function plainVariablesOf(spec: unknown): WorkloadEnvVar[] {
  const env = spec && typeof spec === 'object' ? (spec as { env?: unknown }).env : undefined;
  if (!Array.isArray(env)) return [];
  return env.flatMap(item => (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string'
    ? [{ name: (item as { name: string }).name, value: String((item as { value?: unknown }).value ?? '') }] : []));
}

const SERVICE_NAME = /^[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

/**
 * The name proposed for the copy in the target environment.
 *
 * A service's name is its Cloud Run name, and Cloud Run names are unique in a project and region.
 * Two environments of one project therefore can never both hold a service called `api`: the copy
 * needs a name of its own. The usual convention puts the environment in the name, so `api-dev`
 * copied from `dev` to `prod` is proposed as `api-prod`, and a name without its environment gets
 * the target's appended (`api` becomes `api-prod`). In another project or region the same name is
 * free, and is kept. Null when no valid name comes out (the environment's name has other
 * characters, or the result is too long): the person then types one.
 */
export function copiedServiceName(sourceName: string, sourceEnvironmentName: string, targetEnvironmentName: string,
  sameProjectAndRegion: boolean): string | null {
  if (!sameProjectAndRegion) return sourceName;
  const from = sourceEnvironmentName.toLowerCase();
  const to = targetEnvironmentName.toLowerCase();
  const name = from && sourceName.endsWith(`-${from}`) ? `${sourceName.slice(0, -from.length)}${to}`
    : from && sourceName.startsWith(`${from}-`) ? `${to}${sourceName.slice(from.length)}`
      : `${sourceName}-${to}`;
  return SERVICE_NAME.test(name) && name !== sourceName ? name : null;
}

/** Why an environment cannot be the target of a copy, or null when it can. */
export function copyTargetRefusal(candidate: { sameProject: boolean; tearingDown: boolean }): string | null {
  // Cloud Run in the other project would pull the image as that project's own service agent, and
  // nothing gives it read access to this project's image repository.
  if (!candidate.sameProject) return 'Copying between Google Cloud projects is not supported yet.';
  if (candidate.tearingDown) return 'This environment is being deleted.';
  return null;
}

/** What a copy leaves alone, in plain words, for a new service and for one that exists in the target. */
export function settingsNotCopied(targetExists: boolean): string[] {
  return [
    targetExists
      ? 'Environment variables: the service there keeps its own.'
      : 'Environment variables are copied with their values, because a new service has none. Check each value: it may point at something of the other environment.',
    'Never copied: domains, firewall rules, caching, services that may call it, attached secrets, databases, buckets and topics, alerts, and the Git source. Set these up in the target environment.',
  ];
}

export const COPY_NO_IMAGE_REASON = 'This service has no image running yet. Deploy an image first.';
export const COPY_NO_ENVIRONMENT_REASON = 'This application has no other environment. Create one first.';

/**
 * Whether two services run the same image. Both are pinned references (`repository@sha256:…`), so
 * the same text is the same image; anything else counts as different, and the deploy form then
 * shows what would change.
 */
export function sameRunningImage(source: string, target: string | null): boolean {
  return target !== null && source === target && source.includes('@sha256:');
}
