/**
 * What a proposal holds, and how it is checked and shown. No database, no Google: the tool
 * (proposals.ts) gives the current service, this module answers.
 *
 * An agent may propose only these settings of one Cloud Run service: CPU, memory, minimum and
 * maximum instances, port, ingress and plain variables; and, for a NEW service only, an image in
 * the key's own project's Artifact Registry, checked by its text alone. Any other field is refused,
 * never ignored. For an existing service the proposal holds only what the agent wants to change;
 * every other setting keeps its stored value (merged here, then checked with `parseServiceSpec`,
 * the parser of the service route). The card still shows every setting, changed or not.
 *
 * The stored `settings` (`StoredProposal`) also hold the staleness basis: whether the service
 * existed, its id and a digest of its stored settings when the proposal was left.
 *
 * Three more kinds of proposal hold far less (the end of this file): a new image for an existing
 * service (`StoredImageProposal`), deleting a service (`StoredDeleteProposal`), and turning on one
 * of the project's Google Cloud APIs (nothing stored but the API's name, in the row itself).
 */
import { createHash } from 'node:crypto';
import {
  cpuPresets, InvalidManagedResource, memoryPresets, parseServiceSpec, serviceExposure, workloadEnvVarNameProblem,
} from '../../../../packages/core/src/managed-resources';
import { ImageReferenceError, parseImageReference, pullThroughRegistryOfRepository } from '../../../../packages/core/src/image-reference';
import { GCP_SERVICE_NAME_PATTERN } from '../../../../packages/core/src/apis';
import { PRIVATE_DNS_ZONE_MONTHLY_USD, serviceCallsArePrivate } from '../../../../packages/core/src/private-service-calls';
import { NEW_SERVICE_DEFAULTS } from '../components/workspace/service-defaults';

type Spec = Record<string, unknown>;

/** The most an agent may propose (the person can still choose more in the form). */
export const AGENT_MAX_INSTANCES = 10;
export const AGENT_MAX_MIN_INSTANCES = 2;
export const AGENT_MAX_VARIABLES = 50;
export const AGENT_MAX_VARIABLE_VALUE = 4096;
export const AGENT_MAX_NOTE_LINES = 5;
export const AGENT_MAX_NOTE = 500;

/**
 * Control characters, and characters that change the direction or hide text: every format
 * character (\p{Cf}, tags included), the blank fillers that show as nothing, and variation selectors.
 */
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}\u115f\u1160\u180e\u2800\u3164\uffa0]|\u034f|\u17b4|\u17b5|\p{Variation_Selector}/u;
const UNSAFE_NOTE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Cf}\u115f\u1160\u180e\u2800\u3164\uffa0]|\u034f|\u17b4|\u17b5|\p{Variation_Selector}/u;
const SERVICE_NAME = /^[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

/** The tool's arguments, by name. Anything else is refused. */
export const PROPOSAL_FIELDS = [
  'environmentId', 'serviceName', 'cpu', 'memory', 'minInstances', 'maxInstances', 'port', 'ingress',
  'variables', 'removeVariables', 'image', 'note',
] as const;

/** What the agent asked to change, in the service spec's own terms. Only the fields it sent. */
export interface ProposedChanges {
  cpuPreset?: string;
  memoryPreset?: string;
  minInstances?: number;
  maxInstances?: number;
  port?: number;
  ingress?: 'public' | 'private';
  /** Variables to set or add, by name. */
  setVariables?: Record<string, string>;
  /** Variables to remove, by name. */
  removeVariables?: string[];
}

/** The service as it was when the proposal was left. */
export interface ProposalBasis {
  resourceId: string | null;
  specDigest: string | null;
}

/** `agent_proposals.settings`. */
export interface StoredProposal {
  version: 1;
  isNewService: boolean;
  changes: ProposedChanges;
  image: string | null;
  basis: ProposalBasis;
}

export type Checked<T> = { ok: T } | { refusal: string };

/** Keys sorted at every level, so the same settings always give the same text. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable((value as Spec)[key])]));
  }
  return value;
}

/** A digest of a service's stored settings: equal digests, equal settings. */
export function specDigest(spec: unknown): string {
  return createHash('sha256').update(JSON.stringify(stable(spec ?? null))).digest('hex');
}

/** Text from the agent that a person reads: refused when it carries control or direction characters. */
export function plainTextProblem(what: string, text: string, max: number): string | null {
  if ([...text].length > max) return `${what} must be at most ${max} characters.`;
  if (UNSAFE_TEXT.test(text)) return `${what} must be plain text, without control, invisible or direction characters.`;
  return null;
}

function noteProblem(note: string): string | null {
  if ([...note].length > AGENT_MAX_NOTE) return `The note must be at most ${AGENT_MAX_NOTE} characters.`;
  if (UNSAFE_NOTE.test(note)) return 'The note must be plain text, without control, invisible or direction characters.';
  if (note.split('\n').length > AGENT_MAX_NOTE_LINES) return `The note must be at most ${AGENT_MAX_NOTE_LINES} lines.`;
  return null;
}

function wholeIn(value: unknown, low: number, high: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= low && value <= high;
}

/** Plain variables of a spec, in order. */
export function envOf(spec: Spec | null): { name: string; value: string }[] {
  return Array.isArray(spec?.env)
    ? spec.env.flatMap(item => (item && typeof item === 'object' && typeof (item as Spec).name === 'string'
      ? [{ name: (item as Spec).name as string, value: String((item as Spec).value ?? '') }] : []))
    : [];
}

/** The spec a proposal leads to: the current spec (or a new service's defaults) with the changes applied. */
export function mergedSpec(serviceName: string, current: Spec | null, changes: ProposedChanges): Spec {
  const base: Spec = current ?? { name: serviceName, ...NEW_SERVICE_DEFAULTS, computeDriver: 'cloud_run' };
  const env = envOf(current).filter(variable => !changes.removeVariables?.includes(variable.name))
    .map(variable => (changes.setVariables && Object.hasOwn(changes.setVariables, variable.name)
      ? { name: variable.name, value: changes.setVariables[variable.name]! } : variable));
  for (const [name, value] of Object.entries(changes.setVariables ?? {})) {
    if (!env.some(variable => variable.name === name)) env.push({ name, value });
  }
  const { setVariables: _set, removeVariables: _remove, ...plain } = changes;
  const { env: _env, ...rest }: Spec = { ...base, ...plain };
  return { ...rest, ...(env.length ? { env } : {}) };
}

/**
 * Checks the tool's arguments against the current service (null: there is none, so the proposal
 * is for a new service) and the key's Google project. Answers what to store, or a refusal.
 */
export function checkProposal(args: Record<string, unknown>, current: Spec | null, googleProject: string):
  Checked<{ changes: ProposedChanges; image: string | null; note: string; spec: Spec }> {
  const unknown = Object.keys(args).filter(name => !(PROPOSAL_FIELDS as readonly string[]).includes(name));
  if (unknown.length) {
    return { refusal: `A proposal cannot hold ${unknown.join(', ')}. It may hold only: ${PROPOSAL_FIELDS.join(', ')}.` };
  }
  const serviceName = args.serviceName as string;
  const isNew = current === null;
  const changes: ProposedChanges = {};
  if (args.cpu !== undefined) {
    if (!(cpuPresets as readonly unknown[]).includes(args.cpu)) return { refusal: `cpu must be one of ${cpuPresets.join(', ')}.` };
    changes.cpuPreset = args.cpu as string;
  }
  if (args.memory !== undefined) {
    if (!(memoryPresets as readonly unknown[]).includes(args.memory)) return { refusal: `memory must be one of ${memoryPresets.join(', ')}.` };
    changes.memoryPreset = args.memory as string;
  }
  if (args.minInstances !== undefined) {
    if (!wholeIn(args.minInstances, 0, AGENT_MAX_MIN_INSTANCES)) {
      return { refusal: `An agent may propose at most ${AGENT_MAX_MIN_INSTANCES} minimum instances (a whole number from 0).` };
    }
    changes.minInstances = args.minInstances;
  }
  if (args.maxInstances !== undefined) {
    if (!wholeIn(args.maxInstances, 1, AGENT_MAX_INSTANCES)) {
      return { refusal: `An agent may propose at most ${AGENT_MAX_INSTANCES} maximum instances (a whole number from 1).` };
    }
    changes.maxInstances = args.maxInstances;
  }
  if (args.port !== undefined) {
    if (!wholeIn(args.port, 1, 65535)) return { refusal: 'port must be a whole number from 1 to 65535.' };
    changes.port = args.port;
  }
  if (args.ingress !== undefined) {
    if (args.ingress !== 'public' && args.ingress !== 'private') return { refusal: 'ingress must be public or private.' };
    changes.ingress = args.ingress;
  }
  if (args.variables !== undefined) {
    const variables = args.variables;
    if (!variables || typeof variables !== 'object' || Array.isArray(variables)) {
      return { refusal: 'variables must be an object of names and their values.' };
    }
    const entries = Object.entries(variables as Spec);
    if (!entries.length || entries.length > AGENT_MAX_VARIABLES) {
      return { refusal: `variables must name 1 to ${AGENT_MAX_VARIABLES} variables.` };
    }
    for (const [name, value] of entries) {
      const problem = workloadEnvVarNameProblem(name);
      if (problem) return { refusal: problem };
      if (typeof value !== 'string') return { refusal: `The value of ${name} must be text.` };
      const valueProblem = plainTextProblem(`The value of ${name}`, value, AGENT_MAX_VARIABLE_VALUE);
      if (valueProblem) return { refusal: valueProblem };
    }
    changes.setVariables = Object.fromEntries(entries) as Record<string, string>;
  }
  if (args.removeVariables !== undefined) {
    const names = args.removeVariables;
    if (isNew) return { refusal: 'A new service has no variables to remove.' };
    if (!Array.isArray(names) || !names.length || names.length > AGENT_MAX_VARIABLES || names.some(name => typeof name !== 'string')) {
      return { refusal: `removeVariables must list 1 to ${AGENT_MAX_VARIABLES} variable names.` };
    }
    const present = new Set(envOf(current).map(variable => variable.name));
    const missing = (names as string[]).find(name => !present.has(name));
    if (missing !== undefined) return { refusal: `The service has no variable named ${missing}.` };
    if ((names as string[]).some(name => changes.setVariables && Object.hasOwn(changes.setVariables, name))) {
      return { refusal: 'A variable cannot be both set and removed.' };
    }
    changes.removeVariables = [...new Set(names as string[])];
  }
  let image: string | null = null;
  if (args.image !== undefined) {
    if (!isNew) {
      return { refusal: 'An agent may not propose an image for an existing service: putting new code on a service is a deploy, which the person starts in Soldeck.' };
    }
    const checked = checkImage(args.image, googleProject);
    if ('refusal' in checked) return checked;
    image = checked.ok;
  }
  const checkedNote = checkNote(args.note);
  if ('refusal' in checkedNote) return checkedNote;
  const note = checkedNote.ok;
  if (!isNew && !Object.keys(changes).length) return { refusal: 'The proposal changes nothing. Say which settings to change.' };
  const spec = mergedSpec(serviceName, current, changes);
  try {
    parseServiceSpec(spec);
  } catch (error) {
    if (error instanceof InvalidManagedResource) return { refusal: error.message };
    throw error;
  }
  return { ok: { changes, image, note, spec } };
}

/** The agent's note of a tool call (none: empty), or a refusal. */
export function checkNote(value: unknown): Checked<string> {
  const note = value === undefined ? '' : value;
  if (typeof note !== 'string') return { refusal: 'note must be text.' };
  const refusal = noteProblem(note);
  return refusal ? { refusal } : { ok: note };
}

/** A refusal when a tool call holds a field its tool does not take, else null. Never ignored. */
export function unknownFieldRefusal(args: Record<string, unknown>, fields: readonly string[]): string | null {
  const unknown = Object.keys(args).filter(name => !fields.includes(name));
  return unknown.length ? `A proposal cannot hold ${unknown.join(', ')}. It may hold only: ${fields.join(', ')}.` : null;
}

/** An image an agent may propose: only from the key's own project's Artifact Registry, read as text. Nothing is asked of Google. */
export function checkImage(value: unknown, googleProject: string): Checked<string> {
  const refused = `The image must be in this project's own Artifact Registry: REGION-docker.pkg.dev/${googleProject}/REPOSITORY/IMAGE with a tag or digest.`;
  if (typeof value !== 'string') return { refusal: refused };
  try {
    const reference = parseImageReference(value);
    if (reference.registry !== 'artifact-registry' || reference.artifactRegistry.projectId !== googleProject
      || pullThroughRegistryOfRepository(reference.artifactRegistry.repository)) {
      return { refusal: refused };
    }
    return { ok: reference.canonical };
  } catch (error) {
    if (error instanceof ImageReferenceError) return { refusal: refused };
    throw error;
  }
}

/** The service name of a tool call, or a refusal. Checked before anything is looked up. */
export function checkServiceName(value: unknown): Checked<string> {
  if (typeof value !== 'string' || !SERVICE_NAME.test(value)) {
    return { refusal: 'serviceName must be 1 to 48 lowercase letters, numbers or hyphens, starting with a letter and ending with a letter or number.' };
  }
  return { ok: value };
}

/** What a stored proposal asked for, in the tool's own words: what `get_proposal` gives back. */
export function proposedInToolTerms(stored: StoredProposal): Record<string, unknown> {
  const { changes } = stored;
  return {
    ...(changes.cpuPreset !== undefined ? { cpu: changes.cpuPreset } : {}),
    ...(changes.memoryPreset !== undefined ? { memory: changes.memoryPreset } : {}),
    ...(changes.minInstances !== undefined ? { minInstances: changes.minInstances } : {}),
    ...(changes.maxInstances !== undefined ? { maxInstances: changes.maxInstances } : {}),
    ...(changes.port !== undefined ? { port: changes.port } : {}),
    ...(changes.ingress !== undefined ? { ingress: changes.ingress } : {}),
    ...(changes.setVariables ? { variables: changes.setVariables } : {}),
    ...(changes.removeVariables ? { removeVariables: changes.removeVariables } : {}),
    ...(stored.image ? { image: stored.image } : {}),
  };
}

/** The stored settings, or null when they are not a proposal this version of Soldeck wrote. */
export function readStoredProposal(settings: unknown): StoredProposal | null {
  const stored = settings as Partial<StoredProposal> | null;
  if (!stored || stored.version !== 1 || typeof stored.isNewService !== 'boolean' || !stored.changes || typeof stored.changes !== 'object'
    || !stored.basis || typeof stored.basis !== 'object') return null;
  return stored as StoredProposal;
}

/** One row of the card: a setting, its current and proposed value. */
export interface ProposalRow {
  label: string;
  current: string | null;
  proposed: string;
  changed: boolean;
  /** A short plain sentence when this row needs a careful look, else null. */
  risk: string | null;
  /** The proposal removes this variable (the card shows that, not a value). */
  removed?: true;
}

const EXPOSURE_WORDS = {
  internal: 'Internal: only from inside the project\'s network',
  authenticated: 'Authenticated: from the internet, callers need Google Cloud permission',
  public: 'Public: anyone on the internet, without signing in',
} as const;

function exposureWords(spec: Spec | null): string | null {
  const exposure = spec ? serviceExposure(spec) : null;
  return exposure ? EXPOSURE_WORDS[exposure] : null;
}

const COST_RISK = 'Can cost more.';
const PRIVATE_CALLS_RISK = 'The services that may call it are connected to the environment\'s private network, '
  + `which adds a private DNS zone if the environment has none (about $${PRIVATE_DNS_ZONE_MONTHLY_USD.toFixed(2)} a month).`;
const VALUE_RISK = 'A variable value the service will use: check where it points.';

/** A name that suggests a destination or a credential. */
const DESTINATION_NAME = /URL|URI|HOST|ENDPOINT|ADDR|DSN|KEY|TOKEN|SECRET|PASS|AUTH|CREDENTIAL|WEBHOOK|PROXY|DOMAIN|BUCKET|PATH/i;
/** A value that looks like an address or location: `://`, a host name or IP address (with port or path), `host:port`, or a file path. */
const DESTINATION_VALUE = /:\/\/|^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*(?::\d+)?(?:\/\S*)?$|^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/\S*)?$|^[a-z0-9.-]+:\d{2,5}$|^(?:~|\.{1,2})?\/|^[a-z]:\\/i;

/** A changed variable earns the "check where it points" sentence only when it may point somewhere or hold a credential. */
export function variableNeedsCheck(name: string, ...values: (string | null | undefined)[]): boolean {
  return DESTINATION_NAME.test(name) || values.some(value => typeof value === 'string' && DESTINATION_VALUE.test(value.trim()));
}

/**
 * Every setting an agent may propose with its current value (null for a new service), changed or
 * not, so the person sees the whole picture; every plain variable, with its value.
 */
export function proposalRows(stored: StoredProposal, serviceName: string, current: Spec | null): ProposalRow[] {
  const proposed = mergedSpec(serviceName, current, stored.changes);
  const rows: ProposalRow[] = [];
  const show = (value: unknown) => (value === undefined || value === null ? null : String(value));
  const add = (label: string, now: unknown, next: unknown, risk: (changed: boolean) => string | null = () => null) => {
    const currentText = current ? show(now) : null;
    const proposedText = show(next) ?? '';
    const changed = !current || currentText !== show(next);
    rows.push({ label, current: currentText, proposed: proposedText, changed, risk: risk(changed) });
  };
  const bigger = (field: string, order: readonly unknown[] | null = null) => (changed: boolean) => {
    if (!changed) return null;
    if (!current) return field === 'minInstances' && Number(proposed.minInstances) > 0 ? 'Instances that always run cost money even without traffic.' : null;
    const rank = (value: unknown) => (order ? order.indexOf(value) : Number(value));
    return rank(proposed[field]) > rank(current[field]) ? COST_RISK : null;
  };
  const isNew = stored.isNewService;
  if (isNew) rows.push({ label: 'Name', current: null, proposed: serviceName, changed: true, risk: null });
  if (stored.image) {
    rows.push({ label: 'Image', current: null, proposed: stored.image, changed: true,
      risk: IMAGE_RISK });
  }
  add('CPU', current?.cpuPreset, proposed.cpuPreset, bigger('cpuPreset', cpuPresets));
  add('Memory', current?.memoryPreset, proposed.memoryPreset, bigger('memoryPreset', memoryPresets));
  add('Minimum instances', current?.minInstances, proposed.minInstances, bigger('minInstances'));
  add('Maximum instances', current?.maxInstances, proposed.maxInstances, bigger('maxInstances'));
  add('Port', current?.port, proposed.port);
  add('Who can reach it', exposureWords(current), exposureWords(proposed), changed => {
    if (changed && proposed.ingress === 'public' && current?.ingress !== 'public') return 'Reachable from the internet.';
    // Its callers then go through the environment's private network, which may add the network and a private DNS zone.
    return changed && serviceCallsArePrivate(proposed) && !serviceCallsArePrivate(current) ? PRIVATE_CALLS_RISK : null;
  });
  const before = new Map(envOf(current).map(variable => [variable.name, variable.value]));
  const after = new Map(envOf(proposed).map(variable => [variable.name, variable.value]));
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    if (!after.has(name)) {
      rows.push({ label: `Variable ${name}`, current: before.get(name) ?? null, proposed: 'Removed', changed: true, removed: true,
        risk: 'Removes this variable: check the service does not need it.' });
      continue;
    }
    add(`Variable ${name}`, before.get(name), after.get(name),
      changed => (changed && variableNeedsCheck(name, after.get(name), before.get(name)) ? VALUE_RISK : null));
  }
  return rows;
}

/** The fields of `propose_image`, `propose_service_deletion` and `propose_api`. Anything else is refused. */
export const IMAGE_PROPOSAL_FIELDS = ['environmentId', 'serviceName', 'image', 'note'] as const;
export const DELETE_PROPOSAL_FIELDS = ['environmentId', 'serviceName', 'note'] as const;
export const API_PROPOSAL_FIELDS = ['apiName', 'note'] as const;

/** `agent_proposals.settings` of an `image` proposal: the image, and the service it was left for. */
export interface StoredImageProposal {
  version: 1;
  image: string;
  basis: { resourceId: string };
}

/** `agent_proposals.settings` of a `delete` proposal: the service it was left for. */
export interface StoredDeleteProposal {
  version: 1;
  basis: { resourceId: string };
}

function basisResourceId(settings: unknown): string | null {
  const stored = settings as { version?: unknown; basis?: { resourceId?: unknown } } | null;
  return stored && stored.version === 1 && stored.basis && typeof stored.basis === 'object' && typeof stored.basis.resourceId === 'string'
    ? stored.basis.resourceId : null;
}

/** The stored settings of an `image` proposal, or null when this version of Soldeck did not write them. */
export function readStoredImageProposal(settings: unknown): StoredImageProposal | null {
  const resourceId = basisResourceId(settings);
  const image = (settings as { image?: unknown } | null)?.image;
  return resourceId && typeof image === 'string' && image ? { version: 1, image, basis: { resourceId } } : null;
}

/** The stored settings of a `delete` proposal, or null when this version of Soldeck did not write them. */
export function readStoredDeleteProposal(settings: unknown): StoredDeleteProposal | null {
  const resourceId = basisResourceId(settings);
  return resourceId ? { version: 1, basis: { resourceId } } : null;
}

/** The API name of a tool call (`sqladmin.googleapis.com`), or a refusal. Checked by its text only. */
export function checkApiName(value: unknown): Checked<string> {
  if (typeof value !== 'string' || !GCP_SERVICE_NAME_PATTERN.test(value)) {
    return { refusal: 'apiName must be the name of a Google Cloud API in lowercase, ending in .googleapis.com (for example sqladmin.googleapis.com).' };
  }
  return { ok: value };
}

export const IMAGE_RISK = 'New code: approving runs this image with this service\'s access. It comes from this project\'s registry, and Soldeck has not checked what is in it.';

/** The one row of an `image` card: the image the service runs now, as far as Soldeck knows, and the proposed one. */
export function imageProposalRows(image: string, currentImage: string | null): ProposalRow[] {
  return [{ label: 'Image', current: currentImage ?? 'Not known to Soldeck', proposed: image, changed: true, risk: IMAGE_RISK }];
}

/** The one row of a `delete` card. */
export function deleteProposalRows(serviceName: string): ProposalRow[] {
  return [{
    label: 'Service', current: serviceName, proposed: 'Deleted from Google Cloud, with every revision', changed: true,
    risk: 'Deletes the service: this cannot be undone.',
  }];
}

/** The one row of an `api` card. */
export function apiProposalRows(apiName: string): ProposalRow[] {
  return [{
    label: 'API', current: null, proposed: apiName, changed: true,
    risk: 'Turning on an API lets the whole project use it and can start costs. Soldeck has not checked what this API does.',
  }];
}
