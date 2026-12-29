/**
 * Environment variables of Managed Services, and settings changed outside Soldeck.
 *
 * The rule: Soldeck manages only the plain variables it set (the ones listed on the Service in
 * Soldeck, now or at its last successful apply) and the variables it injects itself (bound Secrets,
 * SOLDECK_EXTERNAL_DATABASES, the address of each service it may call, SOLDECK_SERVICE_URL_<NAME>,
 * and its own address in the variables its `ownUrlEnv` names). Every other variable on the live service was set outside Soldeck
 * (Cloud Console, gcloud). The runner reads those before planning and passes them back unchanged
 * (`kept_env` in the OpenTofu module), so no apply removes them.
 *
 * After planning, `describeServiceChanges` reads OpenTofu's saved plan (`before` is the live service,
 * refreshed from Google Cloud) and names, in plain words, every variable the plan adds, changes or
 * removes, and every setting changed outside Soldeck that the plan would undo or remove.
 */
import {
  serviceInvokers, serviceOwnUrlEnv, serviceUrlEnvVarName, type PlannedResource, type ServiceSpec, type WorkloadEnvVar,
} from '../../../packages/core/src/managed-resources';
import { secretVariableName } from '../../../packages/core/src/managed-extras';
import { topicEnvFor, topicVariableWords } from '../../../packages/core/src/topics';
import { settingValue } from '../../../packages/core/src/setting-change-words';
import type { TofuPlanView } from '@soldeck/gcp/structural-apply-recovery';
import { googleFetch, isTransientAnswer, transientReadReason, type TransientReadOptions } from '@soldeck/gcp/transient-read';
import { explainGoogleRefusal } from '@soldeck/gcp/gcp-denied';
import { readGoogleError, readGoogleJson } from '@soldeck/gcp/google-json';

/** One variable on the live service: a plain value, or a Secret Manager reference as Cloud Run returned it. */
export interface LiveEnvVar {
  name: string;
  value?: string;
  secret?: string;
  version?: string;
}

/** A Service spec on its way to OpenTofu, with the variables kept from outside Soldeck. Never stored. */
export type PlannedServiceSpec = ServiceSpec & { keptEnv?: LiveEnvVar[] };

/** Reads the first container's variables of a live service; null when the service does not exist. */
export type ReadServiceEnv = (projectId: string, region: string, serviceName: string, accessToken: string) =>
  Promise<LiveEnvVar[] | null>;

interface CloudRunEnv {
  name?: string;
  value?: string;
  valueSource?: { secretKeyRef?: { secret?: string; version?: string } };
}

/** Cloud Run's answer to LiveEnvVar[]; anything Soldeck cannot pass back unchanged is refused. */
export function liveEnvFromCloudRun(service: { template?: { containers?: { env?: CloudRunEnv[] }[] } }, serviceName: string): LiveEnvVar[] {
  const env = service.template?.containers?.[0]?.env ?? [];
  return env.map(variable => {
    if (typeof variable.name !== 'string' || !variable.name) {
      throw new Error(`Cloud Run returned an environment variable without a name on the service ${serviceName}.`);
    }
    const ref = variable.valueSource?.secretKeyRef;
    if (ref) {
      if (typeof ref.secret !== 'string' || !ref.secret) {
        throw new Error(`Cloud Run returned the variable ${variable.name} of the service ${serviceName} without its secret.`);
      }
      return { name: variable.name, secret: ref.secret, ...(typeof ref.version === 'string' && ref.version ? { version: ref.version } : {}) };
    }
    return { name: variable.name, value: typeof variable.value === 'string' ? variable.value : '' };
  });
}

/**
 * The live variables of a Cloud Run service, as the signed-in account. Any answer other than the
 * service or "not found" stops the plan: planning without them could remove variables set outside Soldeck.
 */
export async function readLiveServiceEnv(
  projectId: string, region: string, serviceName: string, accessToken: string, fetchImpl: typeof fetch = fetch,
  retry?: TransientReadOptions,
): Promise<LiveEnvVar[] | null> {
  const path = [projectId, region, serviceName].map(encodeURIComponent);
  // A quota answer (429) or a brief server error (5xx) is tried again before the plan is stopped.
  const response = await googleFetch(fetchImpl, `https://run.googleapis.com/v2/projects/${path[0]}/locations/${path[1]}/services/${path[2]}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  }, { ...retry, timeoutMs: 15_000 });
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  const what = `Could not read the environment variables of the Cloud Run service ${serviceName}`;
  if (!response.ok) {
    // Why, in plain words: still busy after the shared retries, or Google's reason (an API that is off, a permission).
    const payload = await readGoogleError(response);
    const explained = explainGoogleRefusal(response.status, payload);
    const why = isTransientAnswer(response.status, payload) ? ` ${transientReadReason(response.status)}` : explained ? ` ${explained.message}` : '';
    throw new Error(`${what} (HTTP ${response.status}).${why} ` +
      'Soldeck reads them first so that it never removes a variable set outside Soldeck. Nothing was changed.');
  }
  const service = await readGoogleJson<Parameters<typeof liveEnvFromCloudRun>[0]>(response).catch((error: unknown) => {
    throw new Error(`${what}. ${error instanceof Error ? error.message : ''} `
      + 'Soldeck reads them first so that it never removes a variable set outside Soldeck. Nothing was changed.', { cause: error });
  });
  return liveEnvFromCloudRun(service, serviceName);
}

const lastSegment = (reference: string) => reference.slice(reference.lastIndexOf('/') + 1);
const envNames = (env: readonly WorkloadEnvVar[] | undefined) => new Set((env ?? []).map(variable => variable.name));

function appliedService(applied: readonly PlannedResource[], id: string): ServiceSpec | undefined {
  const found = applied.find(resource => resource.id === id && resource.resourceType === 'service');
  return found?.spec as ServiceSpec | undefined;
}

/**
 * Names under which Soldeck injects its Secrets into one Service or Job: every Soldeck Secret of the
 * Environment that is bound to this workload, in the plan or at its last apply (so a Secret being
 * unbound or deleted in this change still counts), by injected name: the name chosen for this
 * workload, or the default (`secretVariableName`), so a variable being renamed counts under both
 * names. A variable of any other name, or named like a Secret that is not bound to this Service, was
 * set outside Soldeck.
 */
export function secretEnvNamesFor(serviceName: string, ...lists: readonly (readonly PlannedResource[])[]) {
  const names = new Map<string, string>();
  for (const resource of lists.flat()) {
    if (resource.resourceType !== 'secret') continue;
    const bound = (resource.spec as { boundWorkloads?: unknown }).boundWorkloads;
    if (Array.isArray(bound) && bound.includes(serviceName)) names.set(secretVariableName(resource.spec, serviceName), resource.spec.name);
  }
  return names;
}

/**
 * Names under which Soldeck gives one Service the address of each service it may call: every
 * Service of the Environment that lets this one call it, in the plan or at its last apply (so a
 * permission being removed in this change still counts), by variable name.
 */
function serviceUrlEnvNamesFor(serviceName: string, ...lists: readonly (readonly PlannedResource[])[]) {
  const names = new Map<string, string>();
  for (const resource of lists.flat()) {
    if (resource.resourceType !== 'service' || !serviceInvokers(resource.spec).includes(serviceName)) continue;
    names.set(serviceUrlEnvVarName(resource.spec.name), resource.spec.name);
  }
  return names;
}

/**
 * Names under which Soldeck gives one Service or Job the path of a topic it publishes to
 * (`SOLDECK_TOPIC_<NAME>`) or of its subscription of a topic it pulls from
 * (`SOLDECK_SUBSCRIPTION_<NAME>`): every topic of the Environment that names this workload, in the
 * plan or at its last apply (so a topic it is taken off in this change still counts), by variable name.
 */
export function topicEnvNamesFor(workloadName: string, ...lists: readonly (readonly PlannedResource[])[]) {
  return topicEnvFor(workloadName, lists.flat().flatMap(resource => resource.resourceType === 'topic' ? [resource.spec] : []));
}

/**
 * Names under which Soldeck gives one Service its own address (`ownUrlEnv`), in the plan or at its
 * last apply (so a name being dropped in this change still counts).
 */
function ownUrlEnvNamesFor(id: string, ...lists: readonly (readonly PlannedResource[])[]) {
  return new Set(lists.flat().filter(resource => resource.id === id && resource.resourceType === 'service')
    .flatMap(resource => serviceOwnUrlEnv(resource.spec)));
}

/**
 * Adds to each Service the variables set outside Soldeck, from `live` (service id to its live
 * variables). A variable is Soldeck's when it is listed on the Service in Soldeck now, at the last
 * successful apply or in an apply since then that did not finish, when it has the name of a Secret
 * Soldeck binds to this Service (now or then), when it holds the address of a service this one may
 * call (now or then), when it holds the Service's own address (now or then), or SOLDECK_EXTERNAL_DATABASES. `owned` holds the last applied specs and the
 * specs of those unfinished applies (`OpenTofuEnvironment.attemptedSpecs`).
 */
export function keepOutsideServiceEnv(
  resources: readonly PlannedResource[],
  owned: readonly PlannedResource[],
  live: ReadonlyMap<string, readonly LiveEnvVar[]>,
): PlannedResource[] {
  const applied = owned;
  return resources.map(resource => {
    if (resource.resourceType !== 'service') return resource;
    const variables = live.get(resource.id);
    if (!variables?.length) return resource;
    const secrets = secretEnvNamesFor(resource.spec.name, resources, applied);
    const ownedEnv = applied.filter(item => item.id === resource.id && item.resourceType === 'service')
      .flatMap(item => [...envNames((item.spec as ServiceSpec).env)]);
    const soldeck = new Set([...envNames(resource.spec.env), ...ownedEnv,
      ...serviceUrlEnvNamesFor(resource.spec.name, resources, applied).keys(),
      ...topicEnvNamesFor(resource.spec.name, resources, applied).keys(),
      ...ownUrlEnvNamesFor(resource.id, [resource], applied), 'SOLDECK_EXTERNAL_DATABASES']);
    const seen = new Set<string>();
    const kept = variables.filter(variable => {
      if (soldeck.has(variable.name) || seen.has(variable.name) || secrets.has(variable.name)) return false;
      seen.add(variable.name);
      return true;
    });
    if (!kept.length) return resource;
    const spec: PlannedServiceSpec = { ...resource.spec, keptEnv: kept.map(variable => ({ ...variable })) };
    return { ...resource, spec };
  });
}

/** The `kept_env` entries of a Service for OpenTofu; empty when nothing was kept. */
export function keptEnvVariables(spec: ServiceSpec) {
  return ((spec as PlannedServiceSpec).keptEnv ?? []).map(variable => variable.secret !== undefined
    ? { name: variable.name, secret: variable.secret, ...(variable.version ? { version: variable.version } : {}) }
    : { name: variable.name, value: variable.value ?? '' });
}

type Block = Record<string, unknown>;
const first = (value: unknown): Block | undefined =>
  Array.isArray(value) && value[0] && typeof value[0] === 'object' ? value[0] as Block : undefined;
const list = (value: unknown): Block[] =>
  Array.isArray(value) ? value.filter((item): item is Block => Boolean(item) && typeof item === 'object') : [];

/** Plan JSON env (a set of blocks) as name to comparable entry. */
function planEnv(service: Block | undefined): Map<string, LiveEnvVar> | null {
  const container = first(first(service?.template)?.containers);
  if (!container) return null;
  const entries = new Map<string, LiveEnvVar>();
  for (const variable of list(container.env)) {
    if (typeof variable.name !== 'string') continue;
    const ref = first(first(variable.value_source)?.secret_key_ref);
    entries.set(variable.name, ref
      ? { name: variable.name, secret: String(ref.secret ?? ''), version: String(ref.version ?? '') }
      : { name: variable.name, value: typeof variable.value === 'string' ? variable.value : '' });
  }
  return entries;
}

const sameEntry = (a: LiveEnvVar, b: LiveEnvVar) =>
  a.value === b.value && a.secret === b.secret && (a.secret === undefined || a.version === b.version);
/** Same Secret Manager secret: Cloud Run may give the short name or the full resource name. */
const sameSecretReference = (a: LiveEnvVar, b: LiveEnvVar) =>
  a.secret !== undefined && b.secret !== undefined && lastSegment(a.secret) === lastSegment(b.secret);

/** Settings shown in Soldeck, read from the plan JSON of a service, with their Soldeck value. */
const SHOWN_SETTINGS: {
  label: string; path: string; live: (service: Block) => unknown; saved: (spec: ServiceSpec) => unknown;
  /** How a value reads, when Cloud Run's own value is not plain words. */
  words?: (value: unknown) => string;
}[] = [
  { label: 'minimum instances', path: 'template.scaling.min_instance_count', live: s => first(first(s.template)?.scaling)?.min_instance_count ?? 0, saved: spec => spec.minInstances },
  { label: 'maximum instances', path: 'template.scaling.max_instance_count', live: s => first(first(s.template)?.scaling)?.max_instance_count, saved: spec => spec.maxInstances },
  { label: 'maximum concurrency', path: 'template.max_instance_request_concurrency', live: s => first(s.template)?.max_instance_request_concurrency, saved: spec => spec.maxConcurrency },
  { label: 'request timeout', path: 'template.timeout', live: s => first(s.template)?.timeout,
    saved: spec => spec.requestTimeoutSeconds === undefined ? undefined : `${spec.requestTimeoutSeconds}s` },
  { label: 'CPU', path: 'template.containers.resources.limits.cpu', live: s => (first(first(first(s.template)?.containers)?.resources)?.limits as Block | undefined)?.cpu,
    saved: spec => spec.cpuPreset },
  { label: 'memory', path: 'template.containers.resources.limits.memory', live: s => (first(first(first(s.template)?.containers)?.resources)?.limits as Block | undefined)?.memory,
    saved: spec => spec.memoryPreset },
  { label: 'port', path: 'template.containers.ports.container_port', live: s => first(first(first(s.template)?.containers)?.ports)?.container_port, saved: spec => spec.port },
  { label: 'ingress', path: 'ingress', live: s => s.ingress, saved: cloudRunIngress, words: value => settingValue('ingress', value) },
];

/**
 * The Cloud Run ingress the module sets for a Service spec (infra/opentofu/serverless-core/main.tf):
 * a service that answers only on its domains takes internal and load balancer traffic, which is
 * Soldeck's own setting and not a change made outside Soldeck.
 */
export function cloudRunIngress(spec: Pick<ServiceSpec, 'ingress' | 'domainsOnly' | 'domains'>): string {
  if (spec.ingress !== 'public') return 'INGRESS_TRAFFIC_INTERNAL_ONLY';
  return spec.domainsOnly === true && (spec.domains?.length ?? 0) > 0 ? 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER' : 'INGRESS_TRAFFIC_ALL';
}

/** A value on one line: a line break in a value set outside Soldeck must never start a line of its own. */
const shown = (value: unknown) => value === undefined || value === null ? 'not set' : String(value).replace(/\s*[\r\n]+\s*/g, ' ');
const names = (items: readonly string[]) => items.join(', ');
const plural = (count: number, one: string, many: string) => count === 1 ? one : many;

/**
 * Attribute paths (array indexes left out) the sentences below already name, per resource address,
 * so the general check of settings changed outside Soldeck (outside-changes.ts) does not name them
 * twice. A path covers the attributes under it, unless `exact`.
 */
export type CoveredPaths = Map<string, { path: string; exact?: boolean }[]>;

/**
 * The variables of each Service (by resource address) that the sentences below name. Every other
 * variable the plan adds, changes, removes or reorders is listed under the Service's own line
 * (plan-setting-changes.ts), so a Service update is never a bare line.
 */
export type NamedVariables = Map<string, Set<string>>;

/**
 * Plain sentences for the change preview about each Service the plan updates: its variables (by
 * name; values stay out of the preview), the variables kept from outside Soldeck, and the settings
 * changed outside Soldeck that the plan would set back or remove. `outsideChanges` holds the last
 * kind; `covered` says which attributes those sentences name.
 */
export function describeServiceChanges(
  view: TofuPlanView,
  resources: readonly PlannedResource[],
  applied: readonly PlannedResource[],
  /** Specs of applies since the last successful one that did not finish: their variables are Soldeck's. */
  attempted: readonly PlannedResource[] = [],
): { lines: string[]; outsideChanges: string[]; covered: CoveredPaths; namedVariables: NamedVariables } {
  const lines: string[] = [];
  const outsideChanges: string[] = [];
  const covered: CoveredPaths = new Map();
  const namedVariables: NamedVariables = new Map();
  let address = '';
  // Every variable a sentence below names; the preview lists every other changed variable under the Service line.
  const named = (name: string) => {
    const set = namedVariables.get(address) ?? new Set<string>();
    set.add(name);
    namedVariables.set(address, set);
    return name;
  };
  const cover = (path: string, exact = false) => {
    const paths = covered.get(address) ?? [];
    paths.push({ path, exact });
    covered.set(address, paths);
  };
  const outside = (sentence: string, path: string, exact = false) => {
    lines.push(sentence);
    outsideChanges.push(sentence);
    cover(path, exact);
  };
  for (const change of view.resource_changes ?? []) {
    if (change.mode !== 'managed' || change.type !== 'google_cloud_run_v2_service') continue;
    if (change.change.actions.join(',') === 'create') {
      // A new Service: its create line lists no variables, so the ones Soldeck sets to its own address and
      // to the topics it uses are named here, as an update names them.
      const created = resources.find(item => item.id === (change as { index?: unknown }).index && item.resourceType === 'service');
      const own = created ? serviceOwnUrlEnv(created.spec).map(name => `${name} (the address of this service)`) : [];
      const topicWords = created
        ? [...topicEnvNamesFor((created.spec as PlannedServiceSpec).name, resources)].map(([name, topic]) => topicVariableWords(name, topic))
        : [];
      if (created && (own.length || topicWords.length)) {
        lines.push(`Service ${(created.spec as PlannedServiceSpec).name}, environment variables: adds ${names([...own, ...topicWords])}.`);
      }
      continue;
    }
    if (change.change.actions.join(',') !== 'update') continue;
    address = change.address;
    // Variables are always described here (by name only), never by the general check.
    cover('template.containers.env');
    const id = (change as { index?: unknown }).index;
    const resource = resources.find(item => item.id === id && item.resourceType === 'service');
    const before = change.change.before;
    const after = change.change.after;
    if (!resource || !before || !after) continue;
    const spec = resource.spec as PlannedServiceSpec;
    const saved = appliedService(applied, resource.id);
    const label = `Service ${spec.name}`;
    const secrets = secretEnvNamesFor(spec.name, resources, applied);
    // Bound at the last apply: Soldeck had set the variable from the Secret.
    const appliedSecrets = secretEnvNamesFor(spec.name, applied);
    // Addresses of the services this one may call, after this change.
    const addresses = serviceUrlEnvNamesFor(spec.name, resources);
    const anyAddresses = serviceUrlEnvNamesFor(spec.name, resources, applied);
    // Its own address, after this change and in any of them.
    const ownAddress = new Set(serviceOwnUrlEnv(spec));
    const anyOwnAddress = ownUrlEnvNamesFor(resource.id, [resource], applied);
    // The topics it publishes to and pulls from, after this change and in any of them.
    const topicVariables = topicEnvNamesFor(spec.name, resources);
    const anyTopicVariables = topicEnvNamesFor(spec.name, resources, applied);

    // Variables.
    const was = planEnv(before);
    const now = planEnv(after);
    if (was && now) {
      const wanted = new Map((spec.env ?? []).map(variable => [variable.name, variable.value]));
      const savedValues = new Map((saved?.env ?? []).map(variable => [variable.name, variable.value]));
      const attemptedNames = new Set(attempted.filter(item => item.id === resource.id && item.resourceType === 'service')
        .flatMap(item => [...envNames((item.spec as ServiceSpec).env)]));
      const adds: string[] = [];
      const changes: string[] = [];
      const removes: string[] = [];
      for (const [name, entry] of now) {
        const callee = addresses.get(name);
        if (callee !== undefined) {
          // Soldeck's own: the address of a service this one may call.
          if (!was.has(name)) adds.push(`${named(name)} (the address of Service ${callee})`);
          else if (!sameEntry(was.get(name)!, entry)) {
            named(name);
            outside(`${label}: the variable ${name} was changed outside Soldeck. This change sets it back to the address of Service ${callee}.`,
              'template.containers.env');
          }
          continue;
        }
        const topic = topicVariables.get(name);
        if (topic) {
          // Soldeck's own: the path of a topic it publishes to, or of its subscription.
          if (!was.has(name)) adds.push(topicVariableWords(named(name), topic));
          else if (!sameEntry(was.get(name)!, entry)) {
            named(name);
            outside(`${label}: the variable ${name} was changed outside Soldeck. This change sets it back to `
              + `${topic.kind === 'topic' ? `the path of the topic ${topic.topic}` : `the path of its subscription of the topic ${topic.topic}`}.`,
            'template.containers.env');
          }
          continue;
        }
        if (ownAddress.has(name)) {
          // Soldeck's own: the service's own address.
          if (!was.has(name)) adds.push(`${named(name)} (the address of this service)`);
          else if (!sameEntry(was.get(name)!, entry)) {
            named(name);
            outside(`${label}: the variable ${name} was changed outside Soldeck. This change sets it back to the address of this service.`,
              'template.containers.env');
          }
          continue;
        }
        const secret = appliedSecrets.get(name);
        if (secret !== undefined && secrets.get(name) === secret) {
          // A Secret Soldeck injects, changed in Google Cloud since (another secret, a plain value).
          const live = was.get(name);
          if (live && !sameSecretReference(live, entry)) {
            named(name);
            outside(`${label}: the variable ${name} was changed outside Soldeck. This change sets it back to the secret ${secret}.`,
              'template.containers.env');
          }
          continue;
        }
        if (!wanted.has(name)) continue;
        const live = was.get(name);
        if (!live) adds.push(named(name));
        else if (!sameEntry(live, entry)) {
          named(name);
          if (savedValues.get(name) === wanted.get(name) && live.value !== savedValues.get(name)) {
            outside(`${label}: the variable ${name} was changed outside Soldeck. This change sets it back to the value saved in Soldeck.`,
              'template.containers.env');
          } else if (!savedValues.has(name)) {
            outside(`${label}: the variable ${name} was set outside Soldeck. Soldeck now manages it and gives it the value saved in Soldeck.`,
              'template.containers.env');
          } else changes.push(name);
        }
      }
      for (const name of was.keys()) {
        if (now.has(name)) continue;
        if (savedValues.has(name) || attemptedNames.has(name)) removes.push(named(name));
        else if (anyAddresses.has(name)) removes.push(`${named(name)} (it may no longer call Service ${anyAddresses.get(name)})`);
        else if (anyOwnAddress.has(name)) removes.push(`${named(name)} (the address of this service)`);
        else if (anyTopicVariables.has(name)) removes.push(topicVariableWords(named(name), anyTopicVariables.get(name)!));
        // Listed under the Service line with the other variables no sentence names (plan-setting-changes.ts).
        else if (name === 'SOLDECK_EXTERNAL_DATABASES' || secrets.has(name)) continue;
        else if (named(name)) outside(`${label}: removes the variable ${name}, which was set outside Soldeck.`, 'template.containers.env');
      }
      const parts = [
        adds.length ? `adds ${names(adds)}` : '',
        changes.length ? `changes ${names(changes)}` : '',
        removes.length ? `removes ${names(removes)}` : '',
      ].filter(Boolean);
      if (parts.length) lines.push(`${label}, environment variables: ${parts.join('; ')}.`);
      const kept = (spec.keptEnv ?? []).map(variable => variable.name);
      if (kept.length) {
        lines.push(`${label} keeps ${plural(kept.length, 'the variable', 'the variables')} ${names(kept)}, set outside Soldeck. ` +
          'Soldeck changes only the variables listed in Soldeck.');
      }
    }

    // Settings shown in Soldeck: compare the live value with what Soldeck last applied.
    if (saved) {
      for (const setting of SHOWN_SETTINGS) {
        const expected = setting.saved(saved);
        if (expected === undefined) continue;
        const live = setting.live(before);
        const planned = setting.live(after);
        if (live === undefined || planned === undefined) continue;
        if (String(live) === String(expected) || String(live) === String(planned)) continue;
        const words = setting.words ?? shown;
        outside(`${label}: ${setting.label} is ${words(live)} in Google Cloud, changed outside Soldeck. ` +
          `This change sets it to ${words(planned)}.`, setting.path);
      }
    }

    // Settings Soldeck does not show: name what the plan would remove.
    const beforeTemplate = first(before.template);
    const afterTemplate = first(after.template);
    if (beforeTemplate && afterTemplate) {
      const extra = list(beforeTemplate.containers).length - list(afterTemplate.containers).length;
      if (extra > 0) {
        outside(`${label}: removes ${extra} extra ${plural(extra, 'container', 'containers')} (sidecars) added outside Soldeck.`,
          'template.containers', true);
      }
      const keptVolumes = new Set(list(afterTemplate.volumes).map(volume => volume.name));
      const volumes = list(beforeTemplate.volumes).map(volume => String(volume.name))
        .filter(name => name !== 'external-cloudsql' && !keptVolumes.has(name));
      if (volumes.length) {
        outside(`${label}: removes the ${plural(volumes.length, 'volume', 'volumes')} ${names(volumes)}, added outside Soldeck.`,
          'template.volumes');
      }
      const connector = first(beforeTemplate.vpc_access)?.connector;
      if (typeof connector === 'string' && connector && first(afterTemplate.vpc_access)?.connector !== connector) {
        outside(`${label}: removes the VPC connector ${lastSegment(connector)}, added outside Soldeck.`, 'template.vpc_access');
      }
      const probe = list(first(beforeTemplate.containers)?.liveness_probe).length;
      if (probe && !list(first(afterTemplate.containers)?.liveness_probe).length) {
        outside(`${label}: removes the liveness probe added outside Soldeck.`, 'template.containers.liveness_probe');
      }
      const afterLabels = (afterTemplate.labels ?? {}) as Block;
      const labels = Object.keys((beforeTemplate.labels ?? {}) as Block).filter(key => !(key in afterLabels));
      if (labels.length) {
        outside(`${label}: removes the revision ${plural(labels.length, 'label', 'labels')} ${names(labels)}, added outside Soldeck.`,
          `template.labels.${labels[0]}`);
        for (const key of labels.slice(1)) cover(`template.labels.${key}`);
      }
    }
  }
  return { lines, outsideChanges, covered, namedVariables };
}
