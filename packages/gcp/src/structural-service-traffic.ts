/**
 * Cloud Run Service traffic around a change to its settings.
 *
 * OpenTofu ignores a service's traffic (deploys and traffic moves own it), but any change to the
 * revision template (memory, CPU, scaling, variables, secrets, the address of a service it may
 * call, the runtime account) makes Cloud Run create a new revision. That revision runs the image of
 * the template: OpenTofu ignores the image too, so it is the image of the last deploy.
 *
 * The rule: a settings change rolls out like a deploy of the same image. Once the new revision is
 * ready, it gets the traffic of every serving revision that runs that same image, and only that.
 * Traffic stays where it is when
 *  - automatic promotion is paused for the service (a rollback paused it),
 *  - no revision serving now runs the template's image (a staged candidate, or a rolled-back image),
 *  - Soldeck could not read which image a serving revision runs,
 *  - the traffic changed since the preview, or
 *  - the new revision does not become ready.
 * A service whose traffic follows the latest revision (one never deployed through Soldeck) is left
 * to Cloud Run when it serves the template's image: Cloud Run sends traffic to the new revision once
 * it is ready, and keeps it on the last ready one when it is not. Otherwise its traffic is first
 * pinned to the revisions serving now, so the new revision gets none.
 *
 * The preview says which of these happens (`describeServiceRollout`). The decision made for the
 * preview is saved with the plan; when the change is applied it is checked again, and it can only
 * become more careful (a move becomes "stays"), never the other way.
 */
import { isDeepStrictEqual } from 'node:util';
import { desiredTrafficConfigurationsMatch, effectiveTrafficMatches, type ServiceTrafficTarget } from '../../core/src/operations';
import { PreviewOutdatedError, ServiceRolloutIncompleteError, type ServiceRolloutResult } from '../../core/src/managed-resources';
import { isCloudRunReportOf, parseImageReference } from '../../core/src/image-reference';
import { RegistryImageResolver } from './image-resolver';
import type { TofuPlanView } from './structural-apply-recovery';
import { googleFetch, isTransientAnswer, transientReadMessage } from './transient-read';
import { explainGoogleRefusal } from './gcp-denied';
import { readGoogleError, readGoogleJson } from './google-json';

/** Google's own reason for a refusal (an API that is off, a missing permission), after the HTTP status, or nothing. */
function refusalReason(status: number, payload: unknown) {
  const explained = explainGoogleRefusal(status, payload);
  return explained ? ` ${explained.message}` : '';
}

const REVISION_TYPE = 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION';
const LATEST_TYPE = 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST';

function pinnedTraffic(value: unknown): ServiceTrafficTarget[] | undefined {
  if (!Array.isArray(value) || !value.length) return;
  const entries: ServiceTrafficTarget[] = [];
  let total = 0;
  for (const target of value) {
    const percent = target?.percent ?? 0;
    if (target?.type !== REVISION_TYPE ||
        typeof target.revision !== 'string' || !target.revision ||
        !Number.isInteger(percent) || percent < 0 || percent > 100) return;
    const revision = shortName(target.revision);
    if (!revision) return;
    entries.push({ type: 'revision', revision, percent, tag: target.tag || undefined });
    total += percent;
  }
  if (total === 100) return entries;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasUnknownValues(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (Array.isArray(value)) return value.some(hasUnknownValues);
  if (isPlainObject(value)) return Object.values(value).some(hasUnknownValues);
  return true;
}

function shortName(value: unknown): string {
  return typeof value === 'string' ? value.slice(value.lastIndexOf('/') + 1) : '';
}

/** One entry of a Cloud Run traffic list, as Cloud Run's API and OpenTofu's state write it. */
interface RawTraffic { type?: string; revision?: string; percent?: number; tag?: string }

/** A Cloud Run v2 Service as its API returns it (only the fields used here). */
export interface CloudRunServiceJson {
  etag?: string;
  reconciling?: boolean;
  latestCreatedRevision?: string;
  latestReadyRevision?: string;
  template?: { revision?: string; containers?: { image?: string }[] };
  traffic?: RawTraffic[];
  trafficStatuses?: RawTraffic[];
  /** Whether the service as a whole is ready (its routes included), with Cloud Run's reason when not. */
  terminalCondition?: { type?: string; state?: string; message?: string };
}

/** A Cloud Run v2 Revision as its API returns it (only the fields used here). */
export interface CloudRunRevisionJson {
  name?: string;
  reconciling?: boolean;
  containers?: { image?: string }[];
  conditions?: { type?: string; state?: string; message?: string }[];
}

/** Reads a service and its revisions, and sets its traffic, as the signed-in account. Tests inject one. */
export interface ServiceRolloutPort {
  readService(projectId: string, region: string, service: string, token: string): Promise<CloudRunServiceJson | null>;
  readRevision(projectId: string, region: string, service: string, revision: string, token: string): Promise<CloudRunRevisionJson | null>;
  /** Sets the service's traffic (only `traffic`, guarded by `etag`) and waits until Cloud Run finished. */
  setTraffic(projectId: string, region: string, service: string, etag: string, traffic: readonly ServiceTrafficTarget[], token: string): Promise<void>;
  /**
   * The digests Cloud Run may report for a revision of a pinned image: its own and, for an image index,
   * its linux/amd64 images' (RegistryImageResolver.cloudRunDigests). Missing: a revision is compared by the
   * image it reports, as it is.
   */
  cloudRunDigests?(image: string): Promise<string[]>;
}

/**
 * The image a revision runs, named the way Soldeck set it. Cloud Run reports a revision of a Docker Hub
 * image, or of an image index, as the linux/amd64 image it pulled (`mirror.gcr.io/library/nginx@sha256:…`,
 * isCloudRunReportOf); when the registry confirms that image belongs to `deployed`, the revision runs
 * `deployed`. Undefined when the registry could not be asked, so the revision counts as not read. Any
 * other image is returned as Cloud Run reported it.
 */
export async function revisionRuns(port: Pick<ServiceRolloutPort, 'cloudRunDigests'>, deployed: string | undefined,
  reported: string | undefined): Promise<string | undefined> {
  if (!deployed || !reported || reported === deployed || !isCloudRunReportOf(deployed, reported) || !port.cloudRunDigests) return reported;
  const lookup = port.cloudRunDigests.bind(port);
  // Called inside a promise: a port that throws at once (an image name it cannot read) counts as not read too.
  const digests = await Promise.resolve().then(() => lookup(deployed)).catch(() => undefined);
  if (!digests) return undefined;
  return digests.includes(reported.slice(reported.indexOf('@') + 1)) ? deployed : reported;
}

/** What the preview promised for one service. Saved with the plan (`PlanMetadata.serviceRollouts`). */
export interface PlannedServiceRollout {
  service: string;
  /**
   * `follows_latest`: Cloud Run sends the new revision the traffic once it is ready.
   * `move`: once it is ready, Soldeck sends it the share of the `replaced` revisions.
   * `keep`: the traffic stays where it is (`reason`).
   */
  mode: 'follows_latest' | 'move' | 'keep';
  reason?: 'paused' | 'image' | 'unread' | 'tag' | 'limit';
  /** Traffic follows the latest revision and no revision is ready: nothing serves, so there is nothing to protect. */
  nothingServes?: boolean;
  /** The traffic is first pinned to the revisions serving now (it follows the latest revision today). */
  pinFirst?: boolean;
  /** The traffic as configured when the preview was made, every entry by revision (latest resolved). */
  baseline: ServiceTrafficTarget[];
  /** The serving revisions that run `image`; their share moves to the new revision. */
  replaced: string[];
  /** The image of the template, which the new revision runs. */
  image?: string;
  /** The latest revision when the preview was made: a newer one is the change's own. */
  previousRevision?: string;
  /**
   * Set when the configured traffic points at a revision that failed, so Cloud Run serves other
   * revisions than configured: the failed revisions with Cloud Run's reason, and the traffic Cloud
   * Run actually serves (what Soldeck puts back if the new revision fails too).
   */
  failed?: { revisions: string[]; message?: string; effective: ServiceTrafficTarget[] };
}

/**
 * A template without its revision name. A Soldeck deploy names its revision (`template.revision`);
 * the module never sets one, so the next plan of the environment clears the name. That is not a
 * change of settings, and must not count as one. (The module must not ignore the name instead: a
 * real settings change would then send the old name with a changed template.)
 */
function withoutRevisionName(template: unknown): unknown {
  if (!Array.isArray(template)) return template;
  return template.map(entry => {
    if (!isPlainObject(entry)) return entry;
    const { revision: _name, ...rest } = entry;
    return rest;
  });
}

/** The service changes of a plan that change its settings, so Cloud Run creates a new revision (the template changes). */
export function serviceTemplateChanges(plan: TofuPlanView): { name: string; before: Record<string, unknown> }[] {
  const changes: { name: string; before: Record<string, unknown> }[] = [];
  for (const resource of plan.resource_changes ?? []) {
    if (resource.type !== 'google_cloud_run_v2_service') continue;
    const { actions, before, after, after_unknown: unknown } = resource.change;
    if (!actions.includes('update') || !before || !after) continue;
    if (isDeepStrictEqual(withoutRevisionName(before.template), withoutRevisionName(after.template)) &&
        !hasUnknownValues(withoutRevisionName(unknown?.template))) continue;
    const name = shortName(before.name);
    if (name) changes.push({ name, before });
  }
  return changes;
}

/**
 * Services whose plan would clear only the revision name a Soldeck deploy set, by their key in the
 * module's `services` variable, with that name. Cloud Run treats a cleared name as a template change
 * and makes a new, identical revision; the runner plans such services again with the name kept
 * (`services[key].revision`), so the plan has no change for them. A service with any other template
 * change keeps no name: Cloud Run names its new revision, so no name is ever used twice.
 */
export function revisionNameOnlyServices(plan: TofuPlanView): Map<string, string> {
  const names = new Map<string, string>();
  for (const resource of plan.resource_changes ?? []) {
    if (resource.type !== 'google_cloud_run_v2_service') continue;
    const { actions, before, after, after_unknown: unknown } = resource.change;
    if (!actions.includes('update') || !before || !after) continue;
    const key = /\["([^"]+)"\]$/.exec(resource.address)?.[1];
    const named = Array.isArray(before.template) && isPlainObject(before.template[0]) ? before.template[0].revision : undefined;
    const now = Array.isArray(after.template) && isPlainObject(after.template[0]) ? after.template[0].revision : undefined;
    if (!key || typeof named !== 'string' || !named || (now ?? '') !== '') continue;
    if (!isDeepStrictEqual(withoutRevisionName(before.template), withoutRevisionName(after.template)) ||
        hasUnknownValues(withoutRevisionName(unknown?.template))) continue;
    names.set(key, named);
  }
  return names;
}

/**
 * Before OpenTofu applies a plan that keeps a deployed revision's name: that revision must still be
 * the service's newest, with the same name in its template. Otherwise the service changed in Google
 * Cloud since the preview, and sending the old name with a changed template would be refused as a
 * name already used. Then nothing is applied and the change is previewed again.
 */
export async function checkKeptRevisionNames(variables: Buffer | string | undefined, context: RolloutContext): Promise<void> {
  if (!variables) return;
  const services = (JSON.parse(variables.toString()) as { services?: Record<string, { name?: string; revision?: string | null }> }).services ?? {};
  for (const service of Object.values(services)) {
    if (!service?.revision || !service.name) continue;
    const live = await context.port.readService(context.projectId, context.region, service.name, context.token);
    if (live && shortName(live.template?.revision) === service.revision && shortName(live.latestCreatedRevision) === service.revision) continue;
    throw new PreviewOutdatedError(`Service ${service.name} has a newer revision in Google Cloud than ${service.revision}, made after the preview. `
      + 'Nothing was applied. Soldeck makes a new preview of the change; review it again.');
  }
}

/** Traffic entries by revision, with "latest" resolved to the latest ready revision; null when one cannot be resolved. */
function resolvedTraffic(traffic: readonly RawTraffic[] | undefined, latestReady: string): ServiceTrafficTarget[] | null {
  const merged = new Map<string, ServiceTrafficTarget>();
  let total = 0;
  for (const entry of traffic ?? []) {
    const percent = entry.percent ?? 0;
    if (!Number.isInteger(percent) || percent < 0 || percent > 100) return null;
    const revision = entry.type === LATEST_TYPE ? latestReady : entry.type === REVISION_TYPE ? shortName(entry.revision) : '';
    if (!revision) return null;
    const tag = entry.tag || undefined;
    const key = JSON.stringify([revision, tag ?? null]);
    const existing = merged.get(key);
    if (existing) existing.percent += percent;
    else merged.set(key, { type: 'revision', revision, percent, ...(tag ? { tag } : {}) });
    total += percent;
  }
  return total === 100 ? [...merged.values()] : null;
}

/** Revisions with a share of the traffic, and that share. */
function servingShares(baseline: readonly ServiceTrafficTarget[]): Map<string, number> {
  const shares = new Map<string, number>();
  for (const target of baseline) {
    if (target.percent > 0) shares.set(target.revision, (shares.get(target.revision) ?? 0) + target.percent);
  }
  return shares;
}

/** The traffic Cloud Run actually serves (`trafficStatuses`), every entry by revision; null when unreadable. */
function effectiveTraffic(live: CloudRunServiceJson): ServiceTrafficTarget[] | null {
  const latestReady = shortName(live.latestReadyRevision);
  return resolvedTraffic((live.trafficStatuses ?? []).map(entry => entry.revision ? { ...entry, type: REVISION_TYPE } : entry), latestReady);
}

function followsLatestOnly(traffic: readonly RawTraffic[] | undefined): boolean {
  return (traffic ?? []).every(entry => entry.type === LATEST_TYPE || !(entry.percent ?? 0)) &&
    (traffic ?? []).some(entry => entry.type === LATEST_TYPE && (entry.percent ?? 0) > 0);
}

/**
 * The image Soldeck's module gives a service it creates, before any deploy (`service_image` in
 * infra/opentofu/serverless-core/variables.tf; the runner never sets it). It is Google's public
 * sample and holds none of the user's code, so a new revision of it is the same as the serving one
 * for this rule, although it is a tag. This keeps a never-deployed service changeable.
 */
export const MODULE_PLACEHOLDER_IMAGE = 'us-docker.pkg.dev/cloudrun/container/hello';

/**
 * Whether two image references run the same code for certain. A tag (`:latest`, or none) is
 * resolved again by Cloud Run when it creates a revision, so the same text can be newer code. Only
 * a digest (`@sha256:`) fixes the code; Soldeck's own deploys always use one.
 */
/** How a message names the registry of a pinned image. */
function registryName(image: string | undefined): string {
  return image?.startsWith('docker.io/') ? 'Docker Hub' : 'Artifact Registry';
}

/** How long a failed registry lookup is kept before the registry is asked again. */
const FAILED_LOOKUP_KEPT_MS = 60_000;

export function sameCode(a: string | undefined, b: string | undefined): boolean {
  const code = codeOf(a);
  return code !== null && code === codeOf(b);
}

const DIGEST = /@sha256:[a-f0-9]{64}$/;

/**
 * The code an image stands for, or null when the text does not fix it. Cloud Run reports a
 * revision's image as the digest it resolved (`repo@sha256:...`) while the template keeps what was
 * set (a tag, or a digest), so this compares the two the way Cloud Run reports them:
 * - a digest stands for itself (`repo@sha256:...`; a tag written before it is ignored);
 * - the module's placeholder, with any tag or digest, stands for "Google's sample, no user code";
 * - any other tag stands for unknown code: Cloud Run may resolve it to newer code for a new revision.
 */
function codeOf(image: string | undefined): string | null {
  if (!image) return null;
  const digest = DIGEST.exec(image)?.[0];
  const named = digest ? image.slice(0, -digest.length) : image;
  const slash = named.lastIndexOf('/');
  const colon = named.lastIndexOf(':');
  const repository = colon > slash ? named.slice(0, colon) : named;
  if (repository === MODULE_PLACEHOLDER_IMAGE) return MODULE_PLACEHOLDER_IMAGE;
  return digest ? repository + digest : null;
}

/** Cloud Run accepts at most this many traffic entries (revisions and tags) on a service. */
export const MAX_TRAFFIC_ENTRIES = 10;

function readyState(revision: CloudRunRevisionJson | null): { state: 'ready' | 'failed' | 'pending'; message?: string } {
  const ready = revision?.conditions?.find(condition => condition.type === 'Ready');
  if (ready?.state === 'CONDITION_SUCCEEDED' && !revision?.reconciling) return { state: 'ready' };
  if (ready?.state === 'CONDITION_FAILED') return { state: 'failed', message: ready.message };
  return { state: 'pending' };
}

/**
 * The rule above, for one service whose settings change, from what Cloud Run says now.
 * `images` maps each serving revision to its image (missing: could not be read).
 */
export function decideServiceRollout(input: {
  service: string;
  live: CloudRunServiceJson | null;
  images: ReadonlyMap<string, string | undefined>;
  paused: boolean;
  /** Configured revisions that failed, with Cloud Run's reason (read with their images). */
  failedRevisions?: ReadonlyMap<string, string | undefined>;
}): PlannedServiceRollout {
  const { service, live } = input;
  const latestReady = shortName(live?.latestReadyRevision);
  const baseline = live ? resolvedTraffic(live.traffic, latestReady) : null;
  const followsLatest = (live?.traffic ?? []).some(entry => entry.type === LATEST_TYPE && (entry.percent ?? 0) > 0);
  const image = live?.template?.containers?.[0]?.image || undefined;
  const effective = live ? effectiveTraffic(live) : null;
  const failedRevisions = [...input.failedRevisions?.keys() ?? []].sort();
  const failed = failedRevisions.length && effective && baseline && !sameTraffic(effective, baseline)
    ? { revisions: failedRevisions, effective, ...(input.failedRevisions!.get(failedRevisions[0]) ? { message: input.failedRevisions!.get(failedRevisions[0]) } : {}) }
    : undefined;
  const base = {
    service, baseline: baseline ?? [], replaced: [] as string[], ...(image ? { image } : {}),
    ...(live?.latestCreatedRevision ? { previousRevision: shortName(live.latestCreatedRevision) } : {}),
    ...(failed ? { failed } : {}),
  };
  // Nothing serves (every revision failed): there is no traffic to protect, and Cloud Run sends it to the first ready revision.
  if (live && followsLatestOnly(live.traffic) && !latestReady) return { ...base, mode: 'follows_latest', nothingServes: true };
  if (!live || !baseline) return { ...base, mode: 'keep', reason: 'unread', ...(followsLatest ? { pinFirst: true } : {}) };
  const keep = (reason: PlannedServiceRollout['reason']): PlannedServiceRollout =>
    ({ ...base, mode: 'keep', reason, ...(followsLatest ? { pinFirst: true } : {}) });
  if (input.paused) return keep('paused');
  const shares = servingShares(baseline);
  if (!image || [...shares.keys()].some(revision => !input.images.get(revision))) return keep('unread');
  if (!sameCode(image, image)) return keep('tag');
  const replaced = [...shares.keys()].filter(revision => sameCode(image, input.images.get(revision))).sort();
  if (!replaced.length) return keep('image');
  if (followsLatestOnly(live.traffic)) return { ...base, mode: 'follows_latest', replaced };
  if (trafficAfterMove(baseline, replaced, 'new').length > MAX_TRAFFIC_ENTRIES) return keep('limit');
  return { ...base, mode: 'move', replaced, ...(followsLatest ? { pinFirst: true } : {}) };
}

/** The traffic after the move: the new revision takes the share of `replaced`; tags stay, at 0%. */
export function trafficAfterMove(
  baseline: readonly ServiceTrafficTarget[], replaced: readonly string[], revision: string,
): ServiceTrafficTarget[] {
  const moving = new Set(replaced);
  let moved = 0;
  const kept: ServiceTrafficTarget[] = [];
  for (const target of baseline) {
    if (!moving.has(target.revision)) {
      kept.push({ ...target });
      continue;
    }
    moved += target.percent;
    if (target.tag) kept.push({ ...target, percent: 0 });
  }
  return [{ type: 'revision', revision, percent: moved }, ...kept];
}

function shareList(baseline: readonly ServiceTrafficTarget[], only?: readonly string[]): string {
  return [...servingShares(baseline)].filter(([revision]) => !only || only.includes(revision))
    .map(([revision, percent]) => `${revision} (${percent}%)`).join(', ');
}

function total(baseline: readonly ServiceTrafficTarget[], revisions: readonly string[]) {
  return [...servingShares(baseline)].filter(([revision]) => revisions.includes(revision)).reduce((sum, [, percent]) => sum + percent, 0);
}

const KEEP_REASONS: Record<NonNullable<PlannedServiceRollout['reason']>, string> = {
  paused: 'automatic promotion is paused for this service',
  image: 'the revisions serving now run another image than the new revision would (a staged or rolled-back image)',
  unread: 'Soldeck could not read which image the revisions serving now run',
  tag: 'its image is a tag, not a digest (@sha256:...), so Cloud Run may resolve it to newer code for the new revision',
  limit: `the move would need more than ${MAX_TRAFFIC_ENTRIES} traffic entries, Cloud Run's limit; remove unused tags in Traffic controls first`,
};

/** What to do next when traffic stays. With a staged image, promoting the staged revision would leave these settings behind. */
function keepAdvice(reason: PlannedServiceRollout['reason'], revision: string): string {
  return reason === 'image'
    ? `The new revision runs the staged image with these settings: send traffic to ${revision} in Traffic controls when you are ready to release both. `
      + 'Promoting an earlier staged revision does not carry these settings.'
    : `Send traffic to ${revision} in Traffic controls when you are ready.`;
}

/** A time limit in words ("10 minutes", "45 seconds"). */
export function inWords(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000} minute${ms === 60_000 ? '' : 's'}`;
  const seconds = Math.round(ms / 1000);
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}

/** The preview's sentence for one service (plain words; one line). */
export function describeServiceRollout(rollout: PlannedServiceRollout): string {
  const failed = rollout.failed;
  const head = `Service ${rollout.service} gets a new revision with these settings.` + (failed
    ? ` Its traffic is set to ${shareList(rollout.baseline)}, but ${failed.revisions.join(', ')} failed`
      + `${failed.message ? ` (${failed.message.replace(/\.$/, '')})` : ''}, so Cloud Run serves ${shareList(failed.effective) || 'nothing'} instead.`
    : '');
  const serving = shareList(rollout.baseline) || 'the revisions serving now';
  const servingWord = (count: number) => failed ? `${count === 1 ? 'is' : 'are'} set to` : `serve${count === 1 ? 's' : ''} now`;
  const staysOn = failed ? `Cloud Run keeps serving ${shareList(failed.effective) || 'nothing'}` : `traffic stays on ${serving}`;
  const pin = rollout.pinFirst ? ` Its traffic follows the latest revision, so when you apply this change Soldeck first pins it to ${serving} `
    + '(no traffic moves) and previews the change again.' : '';
  if (rollout.mode === 'keep') {
    return `${head}${pin} It gets no traffic: ${KEEP_REASONS[rollout.reason ?? 'unread']}. ${staysOn[0].toUpperCase()}${staysOn.slice(1)}. `
      + keepAdvice(rollout.reason, 'the new revision');
  }
  const ifNot = ` If it does not become ready, ${staysOn}.`;
  if (rollout.mode === 'follows_latest' && rollout.nothingServes) {
    return `${head} No revision of it is ready now, so nothing serves. Its traffic follows the latest revision, so Cloud Run sends it `
      + 'all traffic once it is ready.';
  }
  if (rollout.mode === 'follows_latest') {
    return `${head} Its traffic follows the latest revision, so Cloud Run sends it all traffic once it is ready, `
      + `like a deploy of the same image.${ifNot}`;
  }
  const moved = total(rollout.baseline, rollout.replaced);
  const others = [...servingShares(rollout.baseline).keys()].filter(revision => !rollout.replaced.includes(revision));
  const rest = others.length ? ` ${shareList(rollout.baseline, others)} keep${others.length === 1 ? 's' : ''} ${others.length === 1 ? 'its share' : 'their shares'}: another image.` : '';
  return `${head}${pin} Once Cloud Run reports it ready, Soldeck sends it the ${moved}% that ${shareList(rollout.baseline, rollout.replaced)} `
    + `${servingWord(rollout.replaced.length)} (same image), like a deploy of the same image.${rest}${ifNot}`;
}

/** Reads Cloud Run and decides, for every service of the plan whose settings change. No change is made. */
export async function planServiceRollouts(
  plan: TofuPlanView, target: { projectId: string; region: string; pausedServices?: readonly string[] },
  port: ServiceRolloutPort | undefined, token: string,
): Promise<PlannedServiceRollout[]> {
  const rollouts: PlannedServiceRollout[] = [];
  for (const { name } of serviceTemplateChanges(plan)) {
    const live = port ? await port.readService(target.projectId, target.region, name, token) : null;
    const images = new Map<string, string | undefined>();
    const failedRevisions = new Map<string, string | undefined>();
    const baseline = live ? resolvedTraffic(live.traffic, shortName(live.latestReadyRevision)) : null;
    if (port && live && baseline) {
      for (const revision of servingShares(baseline).keys()) {
        const read = await port.readRevision(target.projectId, target.region, name, revision, token);
        images.set(revision, await revisionRuns(port, live.template?.containers?.[0]?.image || undefined, read?.containers?.[0]?.image || undefined));
        const state = readyState(read);
        if (state.state === 'failed') failedRevisions.set(revision, state.message);
      }
    }
    rollouts.push(decideServiceRollout({ service: name, live, images, failedRevisions, paused: target.pausedServices?.includes(name) ?? false }));
  }
  return rollouts;
}

/** Saved rollouts, checked when a saved plan is loaded; anything else is refused. */
export function validPlannedRollouts(value: unknown): value is PlannedServiceRollout[] {
  const targets = (entries: unknown) => Array.isArray(entries) && entries.every(entry => isPlainObject(entry) &&
    entry.type === 'revision' && typeof entry.revision === 'string' && Number.isInteger(entry.percent) &&
    (entry.tag === undefined || typeof entry.tag === 'string'));
  return Array.isArray(value) && value.every(entry => isPlainObject(entry) &&
    typeof entry.service === 'string' && ['follows_latest', 'move', 'keep'].includes(entry.mode as string) &&
    (entry.reason === undefined || ['paused', 'image', 'unread', 'tag', 'limit'].includes(entry.reason as string)) &&
    (entry.pinFirst === undefined || typeof entry.pinFirst === 'boolean') &&
    (entry.nothingServes === undefined || typeof entry.nothingServes === 'boolean') &&
    targets(entry.baseline) && Array.isArray(entry.replaced) && entry.replaced.every(item => typeof item === 'string') &&
    (entry.image === undefined || typeof entry.image === 'string') &&
    (entry.previousRevision === undefined || typeof entry.previousRevision === 'string') &&
    (entry.failed === undefined || (isPlainObject(entry.failed) && Array.isArray(entry.failed.revisions) &&
      entry.failed.revisions.every(item => typeof item === 'string') && targets(entry.failed.effective) &&
      (entry.failed.message === undefined || typeof entry.failed.message === 'string'))));
}

const TRAFFIC_CHANGED = 'Service traffic changed or is still reconciling. Refresh the Service and create a new plan.';

/**
 * Checks before OpenTofu applies (nothing has changed yet): a Cloud Run Service is never replaced,
 * and with `token`, the traffic of every service whose settings change is still what the preview
 * read. A change of traffic since then stops the apply.
 */
export async function checkStructuralServiceTraffic(
  plan: TofuPlanView, project: string, region: string, token?: string,
  request: typeof fetch | Pick<ServiceRolloutPort, 'readService'> = fetch,
  rollouts: readonly PlannedServiceRollout[] = [],
) {
  for (const resource of plan.resource_changes ?? []) {
    if (resource.type !== 'google_cloud_run_v2_service') continue;
    const { actions } = resource.change;
    if (actions.includes('create') && actions.includes('delete')) {
      throw new Error('Replacing this Cloud Run Service would discard its serving revisions. Create a separate Service for the replacement.');
    }
  }
  if (token === undefined) return;
  for (const { name, before } of serviceTemplateChanges(plan)) {
    // The runner reads through its rollout port, the same reader the preview used (and tests fake).
    const service = typeof request === 'function' ? await readByFetch(request, project, region, name, token)
      : await request.readService(project, region, name, token);
    if (!service) throw new Error('Could not verify serving revisions before OpenTofu apply (the service was not found).');
    if (service.reconciling) throw new Error(TRAFFIC_CHANGED);
    // Traffic set to a revision that failed: Cloud Run serves other revisions, as the preview said.
    const failed = rollouts.find(rollout => rollout.service === name)?.failed;
    const baseline = pinnedTraffic(before.traffic);
    if (baseline) {
      const desired = pinnedTraffic(service.traffic);
      // As the preview reads it: an entry that names a revision is that revision, also one Cloud Run
      // still types "latest" (it keeps that entry while traffic is set to a revision that failed).
      const effective = effectiveTraffic(service) ?? undefined;
      if (!desired || !effective || !desiredTrafficConfigurationsMatch(baseline, desired) ||
          !effectiveTrafficMatches(failed?.effective ?? baseline, effective)) {
        if (desired && effective && desiredTrafficConfigurationsMatch(baseline, desired)) {
          // Configured as the preview read, but Cloud Run serves other revisions: one of them failed since.
          throw new PreviewOutdatedError(`Cloud Run serves other revisions of Service ${name} than its traffic is set to, `
            + 'because a revision failed after the preview was made. Nothing was applied. Soldeck makes a new preview of the change; review it again.');
        }
        throw new Error(TRAFFIC_CHANGED);
      }
      continue;
    }
    // Traffic that follows the latest revision: it must still be configured as the preview read it.
    const key = (entries: unknown) => (Array.isArray(entries) ? entries as RawTraffic[] : [])
      .filter(entry => (entry.percent ?? 0) > 0 || entry.tag)
      .map(entry => JSON.stringify([entry.type, shortName(entry.revision) || null, entry.percent ?? 0, entry.tag || null])).sort();
    if (!isDeepStrictEqual(key(before.traffic), key(service.traffic))) throw new Error(TRAFFIC_CHANGED);
  }
}

async function readByFetch(request: typeof fetch, project: string, region: string, name: string, token: string) {
  const path = [project, region, name].map(encodeURIComponent);
  const url = 'https://run.googleapis.com/v2/projects/' + path[0] + '/locations/' + path[1] + '/services/' + path[2];
  // A read: tried again after 429 or 5xx (transient-read.ts).
  const response = await googleFetch(request, url, { headers: { Authorization: 'Bearer ' + token } }, { timeoutMs: 15_000 });
  if (!response.ok) {
    const payload = await readGoogleError(response);
    if (isTransientAnswer(response.status, payload)) {
      throw new Error('Could not verify serving revisions before OpenTofu apply. ' + transientReadMessage(url, response.status));
    }
    throw new Error('Could not verify serving revisions before OpenTofu apply (HTTP ' + response.status + ').' + refusalReason(response.status, payload));
  }
  return await readGoogleJson<CloudRunServiceJson>(response);
}

export interface RolloutContext {
  projectId: string;
  region: string;
  port: ServiceRolloutPort;
  token: string;
  /** Services whose automatic promotion is paused now. */
  pausedServices?: readonly string[];
  sleep: (ms: number) => Promise<void>;
  /** How long to wait for a new revision to become ready (default 10 minutes), and how often to look. */
  readyTimeoutMs?: number;
  pollIntervalMs?: number;
}

function sameTraffic(a: readonly ServiceTrafficTarget[], b: readonly ServiceTrafficTarget[]) {
  const keys = (entries: readonly ServiceTrafficTarget[]) => entries.filter(entry => entry.percent > 0 || entry.tag)
    .map(entry => JSON.stringify([entry.revision, entry.percent, entry.tag ?? null])).sort();
  return isDeepStrictEqual(keys(a), keys(b));
}

/**
 * Before OpenTofu applies: pins the traffic of every service whose preview said so (or that is no
 * longer safe to leave to Cloud Run) to the revisions serving now, so its new revision gets none.
 * The traffic itself does not move. Returns a sentence for each service it pinned. The saved plan
 * still has the traffic as it was (OpenTofu writes a service's traffic back as planned), so a plan
 * whose services were pinned must not be applied: it is previewed again.
 *
 * Every service is checked before any is pinned, so a service that stops the apply leaves the others
 * alone. When a pin fails after others were made, the error names each pin made and asks for a new
 * preview (`PreviewOutdatedError`).
 */
export async function pinServicesBeforeApply(rollouts: readonly PlannedServiceRollout[], context: RolloutContext): Promise<string[]> {
  const pins: { service: string; etag: string; baseline: ServiceTrafficTarget[] }[] = [];
  for (const rollout of rollouts) {
    const live = await context.port.readService(context.projectId, context.region, rollout.service, context.token);
    if (!live || live.reconciling || !live.etag) throw new Error(TRAFFIC_CHANGED);
    if (!(live.traffic ?? []).some(entry => entry.type === LATEST_TYPE && (entry.percent ?? 0) > 0)) continue;
    const latestReady = shortName(live.latestReadyRevision);
    // Nothing serves: there is no revision to pin to, and no traffic to protect.
    if (!latestReady && followsLatestOnly(live.traffic)) continue;
    let pin = rollout.mode !== 'follows_latest' || rollout.pinFirst === true;
    if (!pin) {
      // Left to Cloud Run only while it is still safe: not paused, and the latest ready revision runs the same code.
      const read = await context.port.readRevision(context.projectId, context.region, rollout.service, latestReady, context.token);
      pin = Boolean(context.pausedServices?.includes(rollout.service)) || !sameCode(live.template?.containers?.[0]?.image, rollout.image) ||
        !sameCode(await revisionRuns(context.port, rollout.image, read?.containers?.[0]?.image), rollout.image);
    }
    if (!pin) continue;
    const baseline = resolvedTraffic(live.traffic, latestReady);
    if (!baseline || (!rollout.nothingServes && !sameTraffic(baseline, rollout.baseline))) throw new Error(TRAFFIC_CHANGED);
    pins.push({ service: rollout.service, etag: live.etag, baseline });
  }
  const pinned: string[] = [];
  for (const pin of pins) {
    const sentence = `Soldeck pinned the traffic of Service ${pin.service} to ${shareList(pin.baseline)}, so its new revision gets none; no traffic moved.`;
    try {
      await context.port.setTraffic(context.projectId, context.region, pin.service, pin.etag, pin.baseline, context.token);
      pinned.push(sentence);
    } catch (error) {
      // Cloud Run may have taken the pin although the answer was lost.
      const after = await context.port.readService(context.projectId, context.region, pin.service, context.token).catch(() => null);
      const pinnedNow = after && pinnedTraffic(after.traffic);
      if (pinnedNow && sameTraffic(pinnedNow, pin.baseline)) {
        pinned.push(sentence);
        continue;
      }
      if (!pinned.length) throw error;
      const detail = error instanceof Error && error.message ? ` (${error.message.replace(/\.$/, '')})` : '';
      throw new PreviewOutdatedError(`${pinned.join(' ')} Soldeck could not pin the traffic of Service ${pin.service}${detail}. `
        + 'Nothing else was applied. Soldeck makes a new preview of the change; review it again.');
    }
  }
  return pinned;
}

/** Waits until the revision is ready or failed, or the deadline passes. */
async function waitUntilReady(context: RolloutContext, service: string, revision: string, deadline: number) {
  for (;;) {
    const state = readyState(await context.port.readRevision(context.projectId, context.region, service, revision, context.token));
    if (state.state !== 'pending' || Date.now() >= deadline) return state;
    await context.sleep(context.pollIntervalMs ?? 5_000);
  }
}

/** Reads the service until Cloud Run has finished updating it, or the deadline passes. */
async function readSettled(context: RolloutContext, read: () => Promise<CloudRunServiceJson | null>, deadline: number) {
  for (;;) {
    const live = await read();
    if (!live?.reconciling || Date.now() >= deadline) return live;
    await context.sleep(context.pollIntervalMs ?? 5_000);
  }
}

/**
 * After traffic moved to `revision`: waits (until `deadline`) until Cloud Run serves it, the service
 * is ready and not updating. A revision can be ready and still fail once it gets traffic (a secret
 * Cloud Run checks only then, for example).
 */
async function confirmServing(context: RolloutContext, service: string, revision: string, deadline: number):
  Promise<{ state: 'serving' } | { state: 'failed'; message?: string } | { state: 'unconfirmed' }> {
  for (;;) {
    const live = await context.port.readService(context.projectId, context.region, service, context.token).catch(() => null);
    const state = readyState(await context.port.readRevision(context.projectId, context.region, service, revision, context.token).catch(() => null));
    if (state.state === 'failed') return { state: 'failed', message: state.message };
    const condition = live?.terminalCondition;
    if (live && !live.reconciling && condition?.state === 'CONDITION_FAILED') return { state: 'failed', message: condition.message };
    const serving = live ? effectiveTraffic(live) : null;
    if (live && !live.reconciling && condition?.state === 'CONDITION_SUCCEEDED' && state.state === 'ready' &&
        serving?.some(entry => entry.revision === revision && entry.percent > 0)) return { state: 'serving' };
    if (Date.now() >= deadline) return { state: 'unconfirmed' };
    await context.sleep(context.pollIntervalMs ?? 5_000);
  }
}

/** Puts the traffic back to `previous` (guarded by the etag read now). True when it is back, also when the answer was lost. */
async function putTrafficBack(context: RolloutContext, service: string, previous: readonly ServiceTrafficTarget[]): Promise<boolean> {
  const read = () => context.port.readService(context.projectId, context.region, service, context.token);
  const isBack = (live: CloudRunServiceJson | null) => {
    const configured = live ? pinnedTraffic(live.traffic) : undefined;
    return Boolean(configured && sameTraffic(configured, previous));
  };
  const live = await read().catch(() => null);
  if (isBack(live)) return true;
  if (!live?.etag) return false;
  try {
    await context.port.setTraffic(context.projectId, context.region, service, live.etag, previous, context.token);
    return true;
  } catch {
    // Cloud Run may set the traffic and still report the failed revision of the template.
    return isBack(await read().catch(() => null));
  }
}

/**
 * After OpenTofu applied: waits for each new revision and moves the traffic the preview promised,
 * when that is still safe. Returns what happened, one plain sentence per service. Throws
 * `ServiceRolloutIncompleteError` (with every result) when a new revision did not become ready, the
 * service did not settle, or the move could not be made or confirmed; the message says where traffic is.
 */
export async function rollOutServiceSettings(
  rollouts: readonly PlannedServiceRollout[], context: RolloutContext,
): Promise<ServiceRolloutResult[]> {
  const results: ServiceRolloutResult[] = [];
  const limitMs = context.readyTimeoutMs ?? 600_000;
  let incomplete = false;
  for (const rollout of rollouts) {
    const { service } = rollout;
    const read = () => context.port.readService(context.projectId, context.region, service, context.token);
    const deadline = Date.now() + limitMs;
    let live = await read();
    const revision = shortName(live?.latestCreatedRevision);
    if (!live || !revision) {
      results.push({ service, outcome: 'not_ready', sentence: `Soldeck could not read Service ${service} after the change. Check its traffic in Traffic controls.` });
      incomplete = true;
      continue;
    }
    if (revision === rollout.previousRevision) {
      results.push({ service, outcome: 'unchanged', sentence: `Service ${service} has no new revision: Cloud Run made none for this change.` });
      continue;
    }
    const ready = await waitUntilReady(context, service, revision, deadline);
    live = await readSettled(context, read, deadline) ?? live;
    const followsLatest = followsLatestOnly(live.traffic);
    const servingNow = resolvedTraffic(live.traffic, shortName(live.latestReadyRevision));
    const before = rollout.failed?.effective ?? effectiveTraffic(live) ?? servingNow ?? rollout.baseline;
    const stays = shareList(before);
    const staysOn = stays ? `traffic stays on ${stays}` : 'nothing serves';
    if (ready.state !== 'ready') {
      const why = ready.state === 'failed' ? `did not become ready${ready.message ? `: ${ready.message.replace(/\.$/, '')}` : ''}.`
        : `was not ready after ${inWords(limitMs)}.`;
      // Nothing to put back: Cloud Run never routed to it. A service that follows the latest revision
      // keeps following it (not pinned): Cloud Run keeps serving the latest ready revision.
      const where = ready.state === 'pending' && followsLatest
        ? `Its traffic follows the latest revision, so Cloud Run sends it the traffic if it becomes ready; until then ${staysOn}.`
        : followsLatest
          ? `Its traffic still follows the latest revision, and Cloud Run keeps serving ${stays || 'the revisions that served before'}, which keeps the earlier settings.`
          : `${staysOn[0].toUpperCase()}${staysOn.slice(1)}${stays ? ', which keeps the earlier settings' : ''}.`;
      results.push({
        service, revision, outcome: 'not_ready',
        sentence: `Service ${service}: the new revision ${revision} has the new settings but ${why} ${where} `
          + (ready.state === 'pending' ? 'If it never becomes ready, correct' : 'Correct') + ' the settings and apply again, or deploy again.',
      });
      incomplete = true;
      continue;
    }
    if (live.reconciling) {
      results.push({
        service, revision, outcome: 'not_moved',
        sentence: `Service ${service}: Cloud Run was still updating the service after ${inWords(limitMs)}, so Soldeck did not move its traffic. `
          + (followsLatest ? `Its traffic follows the latest revision, so Cloud Run sends it to ${revision} once it has finished. `
            : `Traffic stays on ${stays || 'the revisions that served before'}. `)
          + `Check its traffic in Traffic controls and send traffic to ${revision} if it has none.`,
      });
      incomplete = true;
      continue;
    }
    const keep = (why: string, reason?: PlannedServiceRollout['reason']): ServiceRolloutResult => ({
      service, revision, outcome: 'kept',
      sentence: `Service ${service}: the new revision ${revision} is ready with the new settings and no traffic, because ${why}. `
        + `Traffic stays on ${stays || 'the revisions that served before'}. ${keepAdvice(reason, revision)}`,
    });
    // What Cloud Run served before the move: put back if the new revision fails once it gets traffic.
    const previous = rollout.failed?.effective ?? rollout.baseline;
    const confirm = async (moved: ServiceRolloutResult, pinned: boolean) => {
      const outcome = await confirmServing(context, service, revision, Date.now() + limitMs);
      if (outcome.state === 'serving') {
        results.push(moved);
        return;
      }
      incomplete = true;
      if (outcome.state === 'unconfirmed') {
        results.push({ service, revision, outcome: 'not_moved', sentence: `Service ${service}: traffic was sent to the new revision ${revision}, `
          + `but Cloud Run had not confirmed that it serves after ${inWords(limitMs)}. Check its traffic in Traffic controls.` });
        return;
      }
      const back = previous.length ? await putTrafficBack(context, service, previous) : false;
      const reason = outcome.message ? `: ${outcome.message.replace(/\.$/, '')}` : '';
      results.push({
        service, revision, outcome: 'not_ready',
        sentence: `Service ${service}: the new revision ${revision} became ready but failed once it got traffic${reason}. `
          + (back ? `Soldeck put the traffic back on ${shareList(previous)}${pinned ? ' (pinned: it followed the latest revision)' : ''}, which keeps the earlier settings. `
            : `Soldeck could not put the traffic back: send traffic to ${shareList(previous) || 'a working revision'} in Traffic controls. `)
          + 'The settings are applied: correct them (for example the secret or variable the reason names) and apply again.',
      });
    };
    if (followsLatest && shortName(live.latestReadyRevision) === revision) {
      // Cloud Run moved it (the traffic follows the latest revision, which was checked safe before applying).
      await confirm({ service, revision, outcome: 'moved', percent: 100,
        sentence: `Service ${service}: Cloud Run sends all traffic to the new revision ${revision} (its traffic follows the latest revision).` }, true);
      continue;
    }
    if (rollout.mode === 'keep') {
      results.push(keep(KEEP_REASONS[rollout.reason ?? 'unread'], rollout.reason));
      continue;
    }
    if (rollout.mode === 'follows_latest') {
      results.push(keep('its traffic no longer follows the latest revision'));
      continue;
    }
    if (context.pausedServices?.includes(service)) {
      results.push(keep(KEEP_REASONS.paused, 'paused'));
      continue;
    }
    const reportedImage = (await context.port.readRevision(context.projectId, context.region, service, revision, context.token))?.containers?.[0]?.image;
    const newImage = await revisionRuns(context.port, rollout.image, reportedImage);
    if (newImage === undefined && reportedImage) {
      // The registry could not be asked which image the revision runs: not read, so traffic stays (never "the image changed").
      results.push(keep(`Soldeck could not ask ${registryName(rollout.image)} which image the new revision runs (not read)`, 'unread'));
      continue;
    }
    if (!sameCode(newImage, rollout.image)) {
      results.push(sameCode(rollout.image, rollout.image) ? keep('it runs another image than the preview read (the image changed since)')
        : keep(KEEP_REASONS.tag, 'tag'));
      continue;
    }
    // A move: only from the traffic the preview read, and only the share of the revisions with the same image.
    const target = trafficAfterMove(rollout.baseline, rollout.replaced, revision);
    if (target.length > MAX_TRAFFIC_ENTRIES) {
      results.push(keep(KEEP_REASONS.limit, 'limit'));
      continue;
    }
    const percent = target[0].percent;
    const failedFrom = rollout.failed && rollout.replaced.some(name => rollout.failed!.revisions.includes(name));
    const moved: ServiceRolloutResult = { service, revision, outcome: 'moved', percent, from: [...rollout.replaced],
      sentence: failedFrom
        ? `Service ${service}: Soldeck sent the new revision ${revision} the ${percent}% that was set on ${rollout.replaced.join(', ')}, `
          + `which had failed (Cloud Run was serving ${shareList(rollout.failed!.effective) || 'nothing'}).`
        : `Service ${service}: Soldeck sent the new revision ${revision} the ${percent}% that ${rollout.replaced.join(', ')} served.` };
    if (servingNow && sameTraffic(servingNow, target)) {
      await confirm(moved, false);
      continue;
    }
    if (!live.etag || !servingNow || !sameTraffic(servingNow, rollout.baseline)) {
      results.push(keep('its traffic changed since the preview'));
      continue;
    }
    try {
      await context.port.setTraffic(context.projectId, context.region, service, live.etag, target, context.token);
      await confirm(moved, false);
    } catch (error) {
      const after = await read().catch(() => null);
      const nowServing = after ? resolvedTraffic(after.traffic, shortName(after.latestReadyRevision)) : null;
      const detail = error instanceof Error && error.message ? ` (${error.message.replace(/\.$/, '')})` : '';
      if (nowServing && sameTraffic(nowServing, target)) {
        await confirm(moved, false);
      } else if (nowServing && sameTraffic(nowServing, rollout.baseline)) {
        results.push({ service, revision, outcome: 'not_moved', sentence: `Service ${service}: Soldeck could not send traffic to the new revision ${revision}${detail}. `
          + `Traffic stays on ${shareList(rollout.baseline)}; send traffic to ${revision} in Traffic controls.` });
        incomplete = true;
      } else {
        results.push({ service, revision, outcome: 'not_moved', sentence: `Service ${service}: Soldeck could not confirm the traffic move to the new revision ${revision}${detail}. `
          + 'Check its traffic in Traffic controls.' });
        incomplete = true;
      }
    }
  }
  if (incomplete) {
    throw new ServiceRolloutIncompleteError(
      `The change was applied in Google Cloud, but its new settings do not serve traffic yet. ${results.filter(result =>
        result.outcome === 'not_ready' || result.outcome === 'not_moved').map(result => result.sentence).join(' ')}`,
      results,
    );
  }
  return results;
}

/** Cloud Run's v2 API as the signed-in account (the default port). */
export function cloudRunRolloutPort(fetchImpl: typeof fetch = fetch, pollIntervalMs = 2_000,
  sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))): ServiceRolloutPort {
  // Registry reads (Docker Hub anonymously, Artifact Registry as the signed-in account), made only when a revision
  // reports another digest of the template's repository; answers are kept per digest.
  let images: RegistryImageResolver | undefined;
  const failedLookups = new Map<string, { at: number; error: unknown }>();
  const base = (projectId: string, region: string, service: string) => `https://run.googleapis.com/v2/projects/${
    encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/services/${encodeURIComponent(service)}`;
  const get = async <T>(url: string, token: string, what: string): Promise<T | null> => {
    // A read: tried again after 429 or 5xx (transient-read.ts).
    const response = await googleFetch(fetchImpl, url, { headers: { Authorization: `Bearer ${token}` } }, { timeoutMs: 15_000 });
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      const payload = await readGoogleError(response);
      if (isTransientAnswer(response.status, payload)) throw new Error(transientReadMessage(url, response.status));
      throw new Error(`Could not read ${what} (HTTP ${response.status}).${refusalReason(response.status, payload)}`);
    }
    return await readGoogleJson<T>(response);
  };
  return {
    readService: (projectId, region, service, token) =>
      get<CloudRunServiceJson>(base(projectId, region, service), token, `Cloud Run Service ${service}`),
    readRevision: (projectId, region, service, revision, token) =>
      get<CloudRunRevisionJson>(`${base(projectId, region, service)}/revisions/${encodeURIComponent(revision)}`, token, `revision ${revision}`),
    async cloudRunDigests(image) {
      // A failed lookup is kept for a minute, so several revisions of the same image wait for one answer, not one each.
      const now = Date.now();
      const failed = failedLookups.get(image);
      if (failed && now - failed.at < FAILED_LOOKUP_KEPT_MS) throw failed.error;
      try {
        return await (images ??= new RegistryImageResolver({ fetchImpl })).cloudRunDigests(parseImageReference(image));
      } catch (error) {
        if (failedLookups.size >= 100) failedLookups.delete(failedLookups.keys().next().value!);
        failedLookups.set(image, { at: now, error });
        throw error;
      }
    },
    async setTraffic(projectId, region, service, etag, traffic, token) {
      // Carries the etag, so it is tried again only after 429/503 (transient-read.ts); after any other
      // failure, a 409/412 included, the callers read the service again to learn what took effect.
      const response = await googleFetch(fetchImpl, `${base(projectId, region, service)}?updateMask=traffic`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ etag, traffic: traffic.map(target => ({ ...target, type: REVISION_TYPE })) }),
      }, { timeoutMs: 30_000 });
      if (!response.ok) {
        const payload = await readGoogleError(response);
        throw new Error(`Cloud Run refused the traffic change of Service ${service} (HTTP ${response.status}).${refusalReason(response.status, payload)}`);
      }
      let operation = await readGoogleJson<{ name?: string; done?: boolean; error?: { message?: string } }>(response);
      for (let attempt = 0; !operation.done && operation.name && attempt < 300; attempt += 1) {
        await sleep(pollIntervalMs);
        operation = await get<typeof operation>(`https://run.googleapis.com/v2/${operation.name}`, token, 'the traffic change') ?? {};
      }
      if (operation.error) throw new Error(operation.error.message || `Cloud Run refused the traffic change of Service ${service}.`);
      if (!operation.done) throw new Error(`Cloud Run did not finish the traffic change of Service ${service} in time.`);
    },
  };
}
