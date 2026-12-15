// A settings-only change to a Service (same image) rolls out like a deploy of that image: once the new
// revision is ready it gets the traffic of the revisions that run the same image. Traffic stays where it
// is when automatic promotion is paused, when the image would differ, when the traffic changed since the
// preview, or when the new revision does not become ready. The preview says which, in plain words.
import { describe, expect, it, vi } from 'vitest';
import { ServiceRolloutIncompleteError } from '../packages/core/src/managed-resources';
import type { ServiceTrafficTarget } from '../packages/core/src/operations';
import {
  checkKeptRevisionNames, cloudRunRolloutPort, revisionRuns, checkStructuralServiceTraffic, decideServiceRollout, describeServiceRollout, MODULE_PLACEHOLDER_IMAGE,
  pinServicesBeforeApply, revisionNameOnlyServices, planServiceRollouts, rollOutServiceSettings,
  trafficAfterMove, type CloudRunRevisionJson, type CloudRunServiceJson, type PlannedServiceRollout, type ServiceRolloutPort,
} from '../packages/gcp/src/structural-service-traffic';
import type { TofuPlanView } from '../packages/gcp/src/structural-apply-recovery';

const REVISION = 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION';
const LATEST = 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST';
const OLD_IMAGE = 'europe-docker.pkg.dev/example-project/app/api@sha256:' + 'a'.repeat(64);
const NEW_IMAGE = 'europe-docker.pkg.dev/example-project/app/api@sha256:' + 'b'.repeat(64);
const path = (revision: string) => `projects/example-project/locations/europe-west1/services/api/revisions/${revision}`;

type Traffic = { type: string; revision?: string; percent: number; tag?: string };
const pinned = (...entries: [string, number, string?][]): Traffic[] =>
  entries.map(([revision, percent, tag]) => ({ type: REVISION, revision, percent, ...(tag ? { tag } : {}) }));

/** What real Cloud Run reports as a revision's image: the digest it resolved a tag to. */
const resolved = (image: string) => /@sha256:/.test(image) ? image : `${image.replace(/:[^/:]+$/, '')}@sha256:${'e'.repeat(64)}`;
const SECRET_FAILURE = 'Failed to access secret projects/example-project/secrets/key/versions/1: Secret Version is in DISABLED state.';

/**
 * A fake Cloud Run: one service `api`, its revisions, and every traffic change made. Like real Cloud
 * Run, a revision reports the digest its image resolved to; `trafficStatuses` names the revision a
 * "latest" entry serves; and `failOnTraffic` revisions are ready but fail once they get traffic
 * (a disabled secret version, which Cloud Run checks only then), after which Cloud Run keeps serving
 * the revisions that served before and refuses to report a traffic change done.
 */
function fakeCloud(options: {
  traffic: Traffic[]; templateImage: string; revisions: Record<string, string>; latestReady: string; latestCreated?: string;
  failOnTraffic?: string[];
}) {
  const revisions = new Map<string, CloudRunRevisionJson>(Object.entries(options.revisions).map(([name, image]) =>
    [name, { name: path(name), containers: [{ image }], conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }] }]));
  let generation = 1;
  const service: CloudRunServiceJson & { traffic: Traffic[] } = {
    etag: 'etag-1', reconciling: false, latestReadyRevision: path(options.latestReady),
    latestCreatedRevision: path(options.latestCreated ?? options.latestReady),
    template: { containers: [{ image: options.templateImage }] }, traffic: options.traffic, trafficStatuses: options.traffic,
    terminalCondition: { type: 'Ready', state: 'CONDITION_SUCCEEDED' },
  };
  const failOnTraffic = new Set(options.failOnTraffic ?? []);
  const trafficChanges: { etag: string; traffic: ServiceTrafficTarget[] }[] = [];
  /** Entries that follow the latest revision name the one they serve, as in Cloud Run's trafficStatuses. */
  const statuses = (traffic: Traffic[]) => traffic.map(entry => entry.type === LATEST && !entry.revision && service.latestReadyRevision
    ? { ...entry, revision: service.latestReadyRevision } : entry);
  /**
   * Routing: a revision that fails once it gets traffic looks fine for a moment (two reads), then
   * stops being ready; Cloud Run keeps serving what served before (`before`).
   */
  let pendingFailure: { revision: string; reads: number } | null = null;
  function route(before: Traffic[]) {
    const routed = statuses(service.traffic).map(entry => entry.revision?.split('/').at(-1)).filter((revision): revision is string => Boolean(revision));
    const failing = routed.find(revision => failOnTraffic.has(revision));
    if (!failing) {
      service.trafficStatuses = service.traffic;
      service.terminalCondition = { type: 'Ready', state: 'CONDITION_SUCCEEDED' };
      return null;
    }
    service.trafficStatuses = before;
    if (revisions.get(failing)!.conditions![0].state !== 'CONDITION_FAILED') pendingFailure = { revision: failing, reads: 0 };
    return failing;
  }
  function fail(revision: string) {
    revisions.get(revision)!.conditions = [{ type: 'Ready', state: 'CONDITION_FAILED', message: SECRET_FAILURE }];
    service.terminalCondition = { type: 'Ready', state: 'CONDITION_FAILED', message: `Revision '${revision}' is not ready and cannot serve traffic.` };
  }
  const port: ServiceRolloutPort = {
    readService: vi.fn(async () => {
      if (pendingFailure && (pendingFailure.reads += 1) > 2) {
        fail(pendingFailure.revision);
        pendingFailure = null;
      }
      return structuredClone({ ...service, trafficStatuses: statuses(service.trafficStatuses as Traffic[]) });
    }),
    readRevision: vi.fn(async (_p, _r, _s, revision) => structuredClone(revisions.get(revision) ?? null)),
    setTraffic: vi.fn(async (_p: string, _r: string, _s: string, etag: string, traffic: readonly ServiceTrafficTarget[]) => {
      if (etag !== service.etag) throw new Error('Cloud Run refused the traffic change of Service api (HTTP 412).');
      trafficChanges.push({ etag, traffic: [...traffic] });
      const before = statuses(service.trafficStatuses as Traffic[]);
      service.traffic = traffic.map(target => ({ type: REVISION, revision: target.revision, percent: target.percent, ...(target.tag ? { tag: target.tag } : {}) }));
      service.etag = `etag-${generation += 1}`;
      const latestCreated = service.latestCreatedRevision!.split('/').at(-1)!;
      // The traffic is set; the operation still fails while the template's newest revision fails.
      const failed = (revision: string | null) => Boolean(revision && revisions.get(revision)?.conditions?.[0].state === 'CONDITION_FAILED');
      if (failed(route(before)) || (failOnTraffic.has(latestCreated) && failed(latestCreated))) {
        throw new Error(`Revision '${latestCreated}' is not ready and cannot serve traffic. ${SECRET_FAILURE}`);
      }
    }),
  };
  /** What OpenTofu's apply does: a new revision from the template, ready or not; traffic "latest" follows it once ready. */
  function apply(name: string, ready: 'ready' | 'failed' = 'ready', templateImage = service.template!.containers![0].image!) {
    const image = resolved(templateImage);
    const before = statuses(service.trafficStatuses as Traffic[]);
    revisions.set(name, {
      name: path(name), containers: [{ image }],
      conditions: [ready === 'ready' ? { type: 'Ready', state: 'CONDITION_SUCCEEDED' }
        : { type: 'Ready', state: 'CONDITION_FAILED', message: 'The user-provided container failed to start and listen on the port.' }],
    });
    service.latestCreatedRevision = path(name);
    if (ready === 'ready') service.latestReadyRevision = path(name);
    service.template = { containers: [{ image: templateImage }] };
    service.etag = `etag-${generation += 1}`;
    route(before);
  }
  return { service, revisions, port, trafficChanges, apply };
}

/** An OpenTofu saved plan that changes the memory of Service `api` (a new revision). */
function memoryPlan(traffic: Traffic[]): TofuPlanView {
  const template = (memory: string) => [{ containers: [{ image: OLD_IMAGE, resources: [{ limits: { cpu: '1', memory }, cpu_idle: true }] }] }];
  return {
    format_version: '1.2', planned_values: {},
    resource_changes: [{
      mode: 'managed', type: 'google_cloud_run_v2_service', address: 'google_cloud_run_v2_service.services["api"]',
      change: {
        actions: ['update'],
        before: { name: 'api', traffic, template: template('512Mi') },
        after: { name: 'api', traffic, template: template('1Gi') },
      },
    }],
  };
}

const target = { projectId: 'example-project', region: 'europe-west1' };
const context = (port: ServiceRolloutPort, pausedServices: string[] = []) =>
  ({ ...target, port, token: 'token', pausedServices, sleep: async () => {}, readyTimeoutMs: 0 });

describe('the preview of a settings change says what happens to traffic', () => {
  it('moves all traffic when the one serving revision runs the same image, keeping its tags at 0%', async () => {
    const traffic = pinned(['api-00001', 100], ['api-00001', 0, 'stable']);
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const [rollout] = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(rollout).toMatchObject({ service: 'api', mode: 'move', replaced: ['api-00001'], image: OLD_IMAGE, previousRevision: 'api-00001' });
    expect(describeServiceRollout(rollout)).toBe('Service api gets a new revision with these settings. Once Cloud Run reports it ready, '
      + 'Soldeck sends it the 100% that api-00001 (100%) serves now (same image), like a deploy of the same image. '
      + 'If it does not become ready, traffic stays on api-00001 (100%).');
    // Planning changes nothing.
    expect(cloud.port.setTraffic).not.toHaveBeenCalled();
    expect(trafficAfterMove(rollout.baseline, rollout.replaced, 'api-00002')).toEqual([
      { type: 'revision', revision: 'api-00002', percent: 100 },
      { type: 'revision', revision: 'api-00001', percent: 0, tag: 'stable' },
    ]);
  });

  it('with split traffic, moves only the share of the revision that runs the same image', async () => {
    const traffic = pinned(['api-00001', 90], ['api-00002', 10, 'canary']);
    const cloud = fakeCloud({ traffic, templateImage: NEW_IMAGE, revisions: { 'api-00001': OLD_IMAGE, 'api-00002': NEW_IMAGE }, latestReady: 'api-00002' });
    const [rollout] = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(rollout).toMatchObject({ mode: 'move', replaced: ['api-00002'] });
    expect(describeServiceRollout(rollout)).toContain('Soldeck sends it the 10% that api-00002 (10%) serves now (same image), like a deploy of the same image. '
      + 'api-00001 (90%) keeps its share: another image.');
    expect(trafficAfterMove(rollout.baseline, rollout.replaced, 'api-00003')).toEqual([
      { type: 'revision', revision: 'api-00003', percent: 10 },
      { type: 'revision', revision: 'api-00001', percent: 90 },
      { type: 'revision', revision: 'api-00002', percent: 0, tag: 'canary' },
    ]);
  });

  it('keeps traffic when automatic promotion is paused, or when the template runs another image (a staged or rolled-back one)', async () => {
    const traffic = pinned(['api-00001', 100]);
    const same = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const [paused] = await planServiceRollouts(memoryPlan(traffic), { ...target, pausedServices: ['api'] }, same.port, 'token');
    expect(paused).toMatchObject({ mode: 'keep', reason: 'paused' });
    expect(describeServiceRollout(paused)).toBe('Service api gets a new revision with these settings. It gets no traffic: automatic promotion is paused '
      + 'for this service. Traffic stays on api-00001 (100%). Send traffic to the new revision in Traffic controls when you are ready.');

    const staged = fakeCloud({ traffic, templateImage: NEW_IMAGE, revisions: { 'api-00001': OLD_IMAGE, 'api-00002': NEW_IMAGE }, latestReady: 'api-00002' });
    const [image] = await planServiceRollouts(memoryPlan(traffic), target, staged.port, 'token');
    expect(image).toMatchObject({ mode: 'keep', reason: 'image' });
    expect(describeServiceRollout(image)).toContain('It gets no traffic: the revisions serving now run another image than the new revision would');

    // An image Soldeck could not read is not assumed to be the same.
    staged.revisions.delete('api-00001');
    const [unread] = await planServiceRollouts(memoryPlan(traffic), target, staged.port, 'token');
    expect(unread).toMatchObject({ mode: 'keep', reason: 'unread' });
  });

  it('leaves a service that follows the latest revision (never deployed through Soldeck) to Cloud Run when the image is the same', async () => {
    const traffic: Traffic[] = [{ type: LATEST, percent: 100 }];
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const [rollout] = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(rollout).toMatchObject({ mode: 'follows_latest', replaced: ['api-00001'] });
    expect(rollout.pinFirst).toBeUndefined();
    expect(describeServiceRollout(rollout)).toBe('Service api gets a new revision with these settings. Its traffic follows the latest revision, '
      + 'so Cloud Run sends it all traffic once it is ready, like a deploy of the same image. If it does not become ready, traffic stays on api-00001 (100%).');
  });

  it('pins first a service that follows the latest revision when its latest ready revision runs another image', async () => {
    // The last revision created (another image) failed; api-00001 still serves.
    const traffic: Traffic[] = [{ type: LATEST, percent: 100 }];
    const cloud = fakeCloud({ traffic, templateImage: NEW_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001', latestCreated: 'api-00002' });
    const [rollout] = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(rollout).toMatchObject({ mode: 'keep', reason: 'image', pinFirst: true });
    expect(describeServiceRollout(rollout)).toContain('Its traffic follows the latest revision, so when you apply this change Soldeck first pins it to '
      + 'api-00001 (100%) (no traffic moves) and previews the change again. It gets no traffic');
    expect(cloud.port.setTraffic).not.toHaveBeenCalled();

    // Applying pins it before OpenTofu runs: the traffic itself does not move.
    expect(await pinServicesBeforeApply([rollout], context(cloud.port)))
      .toEqual(['Soldeck pinned the traffic of Service api to api-00001 (100%), so its new revision gets none; no traffic moved.']);
    expect(cloud.trafficChanges).toEqual([{ etag: 'etag-1', traffic: [{ type: 'revision', revision: 'api-00001', percent: 100 }] }]);
    cloud.apply('api-00003');
    const [result] = await rollOutServiceSettings([rollout], context(cloud.port));
    expect(result).toMatchObject({ outcome: 'kept', revision: 'api-00003' });
    expect(cloud.trafficChanges).toHaveLength(1);
    expect(cloud.service.traffic).toEqual(pinned(['api-00001', 100]));
  });
});

describe('after the change is applied', () => {
  it('waits for the new revision and sends it the traffic, as the preview said, and says so for Activity', async () => {
    const traffic = pinned(['api-00001', 100]);
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(await pinServicesBeforeApply(rollouts, context(cloud.port))).toEqual([]);
    cloud.apply('api-00002');
    const results = await rollOutServiceSettings(rollouts, context(cloud.port));
    expect(results).toEqual([{
      service: 'api', revision: 'api-00002', outcome: 'moved', percent: 100, from: ['api-00001'],
      sentence: 'Service api: Soldeck sent the new revision api-00002 the 100% that api-00001 served.',
    }]);
    expect(cloud.trafficChanges).toEqual([{ etag: cloud.trafficChanges[0].etag, traffic: [{ type: 'revision', revision: 'api-00002', percent: 100 }] }]);
    // Again (a resumed follow-up): nothing more is moved.
    expect((await rollOutServiceSettings(rollouts, context(cloud.port)))[0].outcome).toBe('moved');
    expect(cloud.trafficChanges).toHaveLength(1);
  });

  it('a service that follows the latest revision: Cloud Run moved it; Soldeck changes no traffic', async () => {
    const traffic: Traffic[] = [{ type: LATEST, percent: 100 }];
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(await pinServicesBeforeApply(rollouts, context(cloud.port))).toEqual([]);
    cloud.apply('api-00002');
    const [result] = await rollOutServiceSettings(rollouts, context(cloud.port));
    expect(result).toMatchObject({ outcome: 'moved', revision: 'api-00002', percent: 100 });
    expect(cloud.port.setTraffic).not.toHaveBeenCalled();
  });

  it('a service that follows the latest revision and was paused after the preview is pinned before applying', async () => {
    const traffic: Traffic[] = [{ type: LATEST, percent: 100 }];
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(await pinServicesBeforeApply(rollouts, context(cloud.port, ['api']))).toHaveLength(1);
    cloud.apply('api-00002');
    const [result] = await rollOutServiceSettings(rollouts, context(cloud.port, ['api']));
    expect(result.outcome).toBe('kept');
    expect(cloud.service.traffic).toEqual(pinned(['api-00001', 100]));
  });

  it('keeps traffic, and says why, when the preview said so or something changed since', async () => {
    const traffic = pinned(['api-00001', 100]);
    const setUp = async () => {
      const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
      return { cloud, rollouts: await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token') };
    };
    // Paused after the preview.
    let { cloud, rollouts } = await setUp();
    cloud.apply('api-00002');
    expect((await rollOutServiceSettings(rollouts, context(cloud.port, ['api'])))[0]).toMatchObject({ outcome: 'kept' });
    expect(cloud.port.setTraffic).not.toHaveBeenCalled();
    // Someone staged another image after the preview: the new revision runs it.
    ({ cloud, rollouts } = await setUp());
    cloud.apply('api-00002', 'ready', NEW_IMAGE);
    const [image] = await rollOutServiceSettings(rollouts, context(cloud.port));
    expect(image).toMatchObject({ outcome: 'kept' });
    expect(image.sentence).toContain('it runs another image than the preview read');
    expect(cloud.port.setTraffic).not.toHaveBeenCalled();
    // The traffic was moved by someone else after the preview.
    ({ cloud, rollouts } = await setUp());
    cloud.apply('api-00002');
    cloud.service.traffic = pinned(['api-00001', 50], ['api-00002', 50]);
    cloud.service.trafficStatuses = cloud.service.traffic;
    expect((await rollOutServiceSettings(rollouts, context(cloud.port)))[0].sentence).toContain('its traffic changed since the preview');
    expect(cloud.port.setTraffic).not.toHaveBeenCalled();
  });

  it('a new revision that does not become ready gets no traffic; the change ends with where traffic is and how to recover', async () => {
    const traffic = pinned(['api-00001', 100]);
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    cloud.apply('api-00002', 'failed');
    const error = await rollOutServiceSettings(rollouts, context(cloud.port)).catch(failure => failure);
    expect(error).toBeInstanceOf(ServiceRolloutIncompleteError);
    expect(error.message).toBe('The change was applied in Google Cloud, but its new settings do not serve traffic yet. '
      + 'Service api: the new revision api-00002 has the new settings but did not become ready: The user-provided container failed to start '
      + 'and listen on the port. Traffic stays on api-00001 (100%), which keeps the earlier settings. Correct the settings and apply again, or deploy again.');
    expect(error.results).toMatchObject([{ service: 'api', revision: 'api-00002', outcome: 'not_ready' }]);
    expect(cloud.port.setTraffic).not.toHaveBeenCalled();
    expect(cloud.service.traffic).toEqual(traffic);

    // Same for a service that follows the latest revision: Cloud Run keeps it on the last ready one.
    const latest = fakeCloud({ traffic: [{ type: LATEST, percent: 100 }], templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const following = await planServiceRollouts(memoryPlan([{ type: LATEST, percent: 100 }]), target, latest.port, 'token');
    latest.apply('api-00002', 'failed');
    const failed = await rollOutServiceSettings(following, context(latest.port)).catch(failure => failure);
    expect(failed).toBeInstanceOf(ServiceRolloutIncompleteError);
    // Not pinned: Cloud Run never routed to the failed revision, and it keeps serving the latest ready one.
    expect(failed.message).toContain('Its traffic still follows the latest revision, and Cloud Run keeps serving api-00001 (100%), which keeps the earlier settings.');
    expect(latest.port.setTraffic).not.toHaveBeenCalled();
    expect(latest.service.traffic).toEqual([{ type: LATEST, percent: 100 }]);
  });

  it('a traffic move Cloud Run refuses leaves traffic where it was and says so; nothing is half-moved', async () => {
    const traffic = pinned(['api-00001', 100]);
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    cloud.apply('api-00002');
    vi.mocked(cloud.port.setTraffic).mockRejectedValueOnce(new Error('Cloud Run refused the traffic change of Service api (HTTP 403).'));
    const error = await rollOutServiceSettings(rollouts, context(cloud.port)).catch(failure => failure);
    expect(error).toBeInstanceOf(ServiceRolloutIncompleteError);
    expect(error.message).toContain('Soldeck could not send traffic to the new revision api-00002 (Cloud Run refused the traffic change of Service api (HTTP 403)). '
      + 'Traffic stays on api-00001 (100%)');
    expect(cloud.service.traffic).toEqual(traffic);
  });

  it('a change that made no new revision moves nothing', async () => {
    const traffic = pinned(['api-00001', 100]);
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect((await rollOutServiceSettings(rollouts, context(cloud.port)))[0].outcome).toBe('unchanged');
    expect(cloud.port.setTraffic).not.toHaveBeenCalled();
  });
});

// Measured on real Cloud Run: a service whose template is docker.io/library/nginx@<index digest> keeps that
// image on the service, while each revision reports Google's mirror and the digest of the linux/amd64 image
// in the index. Digests below are nginx 1.27 and 1.28 as Docker Hub answered.
describe('a service that runs a Docker Hub image, which Cloud Run reports as its mirror', () => {
  const INDEX_127 = 'sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d';
  const AMD64_127 = 'sha256:fafd5f55296511cd0f1c991efa0cb85f323449bf643f3b6d760c6542f020d6e5';
  const INDEX_128 = 'sha256:146adea4768b83c607d0bdfa4188464e3da6e0a3ad4475db1d1d8f64f27c29cc';
  const AMD64_128 = 'sha256:0ee3ad542a77edbf8bd220a6ad7a080134eac7b2bb123c4d4b19e06e50a1fc94';
  const deployed128 = `docker.io/library/nginx@${INDEX_128}`;
  const mirror = (digest: string) => `mirror.gcr.io/library/nginx@${digest}`;
  // Docker Hub's index of each tag lists the linux/amd64 image Cloud Run picks.
  const indexes: Record<string, string[]> = { [deployed128]: [INDEX_128, AMD64_128], [`docker.io/library/nginx@${INDEX_127}`]: [INDEX_127, AMD64_127] };
  const withDockerHub = (port: ServiceRolloutPort, answer = async (image: string) => indexes[image] ?? [image.split('@')[1]]) =>
    Object.assign(port, { cloudRunDigests: vi.fn(answer) });

  it('a settings change moves the traffic of the revision that runs the deployed image, and sends it to the new revision', async () => {
    const traffic = pinned(['api-d53278b3bd90b', 100]);
    const cloud = fakeCloud({ traffic, templateImage: deployed128, revisions: { 'api-d53278b3bd90b': mirror(AMD64_128) }, latestReady: 'api-d53278b3bd90b' });
    withDockerHub(cloud.port);
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(rollouts[0]).toMatchObject({ mode: 'move', replaced: ['api-d53278b3bd90b'], image: deployed128 });
    cloud.apply('api-00003');
    cloud.revisions.get('api-00003')!.containers = [{ image: mirror(AMD64_128) }];
    const [result] = await rollOutServiceSettings(rollouts, context(cloud.port));
    expect(result).toMatchObject({ outcome: 'moved', revision: 'api-00003', percent: 100 });
  });

  it('a rolled-back revision of another tag of the same repository is another image: traffic stays', async () => {
    const traffic = pinned(['api-d53278b3bd90b', 100]);
    const cloud = fakeCloud({ traffic, templateImage: deployed128, revisions: { 'api-d53278b3bd90b': mirror(AMD64_127) }, latestReady: 'api-d53278b3bd90b' });
    withDockerHub(cloud.port);
    const [rollout] = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(rollout).toMatchObject({ mode: 'keep', reason: 'image' });
  });

  it('an Artifact Registry image index: the revision reports the same repository with its linux/amd64 digest', async () => {
    const ar = 'europe-west1-docker.pkg.dev/example-project/app/nginx';
    const traffic = pinned(['api-50079cf5672af', 100]);
    const cloud = fakeCloud({ traffic, templateImage: `${ar}@${INDEX_127}`, revisions: { 'api-50079cf5672af': `${ar}@${AMD64_127}` }, latestReady: 'api-50079cf5672af' });
    withDockerHub(cloud.port, async image => image === `${ar}@${INDEX_127}` ? [INDEX_127, AMD64_127] : [image.split('@')[1]]);
    const [rollout] = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(rollout).toMatchObject({ mode: 'move', replaced: ['api-50079cf5672af'] });
  });

  it('when Docker Hub cannot be asked, the image counts as not read: traffic stays and the preview says why', async () => {
    const traffic = pinned(['api-d53278b3bd90b', 100]);
    const cloud = fakeCloud({ traffic, templateImage: deployed128, revisions: { 'api-d53278b3bd90b': mirror(AMD64_128) }, latestReady: 'api-d53278b3bd90b' });
    withDockerHub(cloud.port, async () => { throw new Error('Docker Hub did not answer in time.'); });
    const [rollout] = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(rollout).toMatchObject({ mode: 'keep', reason: 'unread' });
  });

  it('when Docker Hub cannot be asked at apply (the kept answer is gone), traffic stays and the result says not read, not "the image changed"', async () => {
    const traffic = pinned(['api-d53278b3bd90b', 100]);
    const cloud = fakeCloud({ traffic, templateImage: deployed128, revisions: { 'api-d53278b3bd90b': mirror(AMD64_128) }, latestReady: 'api-d53278b3bd90b' });
    withDockerHub(cloud.port);
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(rollouts[0]).toMatchObject({ mode: 'move' });
    // The worker restarted while the change waited for approval, and Docker Hub is limiting requests now.
    withDockerHub(cloud.port, async () => { throw new Error('Docker Hub is limiting requests from this computer right now.'); });
    cloud.apply('api-00003');
    cloud.revisions.get('api-00003')!.containers = [{ image: mirror(AMD64_128) }];
    const [result] = await rollOutServiceSettings(rollouts, context(cloud.port));
    expect(result).toMatchObject({ outcome: 'kept' });
    expect(result!.sentence).toContain('Soldeck could not ask Docker Hub which image the new revision runs (not read)');
    expect(result!.sentence).not.toContain('the image changed');
  });

  it('a template image the registry lookup cannot read (refused at once, not inside a promise) counts as not read; the preview still works', async () => {
    const odd = `us-docker.pkg.dev/example.com/proj/repo/app@${INDEX_127}`;
    const port = { cloudRunDigests: (image: string): Promise<string[]> => { throw new Error(`cannot read ${image}`); } };
    await expect(revisionRuns(port, odd, `us-docker.pkg.dev/example.com/proj/repo/app@${AMD64_127}`)).resolves.toBeUndefined();
    // The real port: an image name the reference parser refuses.
    const real = cloudRunRolloutPort((async () => { throw new Error('no network in this test'); }) as typeof fetch);
    await expect(revisionRuns(real, `us-docker.pkg.dev/p/r/_app@${INDEX_127}`, `us-docker.pkg.dev/p/r/_app@${AMD64_127}`)).resolves.toBeUndefined();
    await expect(revisionRuns(real, odd, `us-docker.pkg.dev/example.com/proj/repo/app@${AMD64_127}`)).resolves.toBeUndefined();
  });

  it('a failed lookup is kept for a minute: several serving revisions of one image wait for one answer, not one each', async () => {
    let calls = 0;
    const real = cloudRunRolloutPort((async () => { calls += 1; throw new Error('no network in this test'); }) as typeof fetch);
    await expect(revisionRuns(real, deployed128, mirror(AMD64_128))).resolves.toBeUndefined();
    const asked = calls;
    expect(asked).toBeGreaterThan(0);
    await expect(revisionRuns(real, deployed128, mirror(AMD64_127))).resolves.toBeUndefined();
    expect(calls).toBe(asked);
  });
});

it('decides from what Cloud Run says: nothing readable means traffic stays', () => {
  const keep: PlannedServiceRollout = decideServiceRollout({ service: 'api', live: null, images: new Map(), paused: false });
  expect(keep).toMatchObject({ mode: 'keep', reason: 'unread' });
});

// Each runner test plans and applies with real files; under a loaded machine they can take seconds.
describe('the runner: preview, then apply and move', { timeout: 60_000 }, () => {
  const environment = {
    organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'europe-west1',
    changeId: 'change-1', resourceId: 'api', pausedServices: [] as string[],
  };
  const resources = [{ id: 'api', resourceType: 'service', spec: {
    name: 'api', port: 8080, cpuPreset: '1', memoryPreset: '1Gi', minInstances: 0, maxInstances: 5,
    ingress: 'public', computeDriver: 'cloud_run',
  } }] as const;

  async function setUp(ready: 'ready' | 'failed', live: {
    traffic?: Traffic[]; templateImage?: string; latestCreated?: string; revisions?: Record<string, string>;
    show?: (variables: { services: Record<string, { revision?: string }> }) => TofuPlanView;
    /** OpenTofu's apply makes no new revision (nothing in the template changes). */
    noRevision?: boolean;
  } = {}) {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { dirname, join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { GcpOpenTofuStructuralAdapter } = await import('../apps/worker/src/opentofu-runner');
    const { InMemoryStructuralArtifactStore } = await import('../packages/gcp/src/fakes/structural-artifact-store');
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-rollout-'));
    const store = new InMemoryStructuralArtifactStore();
    const traffic = live.traffic ?? pinned(['api-00001', 100]);
    const cloud = fakeCloud({ traffic, templateImage: live.templateImage ?? OLD_IMAGE, revisions: live.revisions ?? { 'api-00001': OLD_IMAGE },
      latestReady: 'api-00001', latestCreated: live.latestCreated });
    const commands: string[] = [];
    const show = (variables: { services: Record<string, { revision?: string }> }) =>
      JSON.stringify({ ...(live.show ?? (() => memoryPlan(traffic)))(variables), planned_values: { root_module: { resources: [] } } });
    const { readFile } = await import('node:fs/promises');
    const adapter = new GcpOpenTofuStructuralAdapter({
      stateLocation: async () => ({ bucket: 'records', source: 'project', store }),
      workDirectory: root, accessToken: async () => 'user-token',
      describeCredentials: async () => ({ path: '/example/signed-in.json' }),
      serviceRollout: cloud.port, sleep: async () => {}, rolloutReadyTimeoutMs: 0,
      execute: async (args: readonly string[], { cwd }: { cwd: string }) => {
        commands.push(args[0]!);
        if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), 'pinned provider');
        if (args[0] === 'plan') {
          await writeFile(join(cwd, 'approved.tfplan'), 'exact saved plan');
          return JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 1, remove: 0 } });
        }
        if (args[0] === 'show') return show(JSON.parse(await readFile(join(cwd, 'terraform.tfvars.json'), 'utf8')));
        // OpenTofu's apply: Cloud Run makes a new revision from the template (the same image).
        if (args[0] === 'apply' && !live.noRevision) cloud.apply('api-00002', ready);
        return '';
      },
    });
    // No global fetch is stubbed: every read of Cloud Run goes through the fake port, so a test that
    // overruns its time can never leave another test without its fake (the network guard would refuse).
    return { adapter, cloud, commands, cleanup: async () => { await rm(root, { recursive: true, force: true }); } };
  }

  it('says in the preview that the new revision gets the traffic, then moves it once it is ready', async () => {
    const { adapter, cloud, commands, cleanup } = await setUp('ready');
    try {
      const plan = await adapter.planEnvironment(environment, resources as never);
      expect(plan.planOutput).toContain('Service api gets a new revision with these settings. Once Cloud Run reports it ready, Soldeck sends it the 100%');
      expect(cloud.port.setTraffic).not.toHaveBeenCalled();
      const applied = await adapter.applyEnvironment(environment, plan.planRef);
      expect(commands).toContain('apply');
      expect(applied.serviceRollouts).toEqual([expect.objectContaining({ service: 'api', revision: 'api-00002', outcome: 'moved', percent: 100 })]);
      expect(cloud.service.traffic).toEqual(pinned(['api-00002', 100]));
      // Applying the same plan again (a retry) returns at once and moves nothing more.
      await adapter.applyEnvironment(environment, plan.planRef);
      expect(cloud.trafficChanges).toHaveLength(1);
    } finally { await cleanup(); }
  });

  it('a new revision that does not become ready: traffic stays, and the apply ends with a message that is not retried', async () => {
    const { adapter, cloud, cleanup } = await setUp('failed');
    try {
      const plan = await adapter.planEnvironment(environment, resources as never);
      const error = await adapter.applyEnvironment(environment, plan.planRef).catch(failure => failure);
      expect(error).toBeInstanceOf(ServiceRolloutIncompleteError);
      expect(error.message).toContain('Traffic stays on api-00001 (100%)');
      expect(cloud.port.setTraffic).not.toHaveBeenCalled();
      expect(cloud.service.traffic).toEqual(pinned(['api-00001', 100]));
    } finally { await cleanup(); }
  });

  it('pins traffic that follows the latest revision when the new revision must not get it, applies nothing, and previews again', async () => {
    const { PreviewOutdatedError } = await import('../packages/core/src/managed-resources');
    // The last revision created runs another image and failed; api-00001 serves through "latest".
    const { adapter, cloud, commands, cleanup } = await setUp('ready', {
      traffic: [{ type: LATEST, percent: 100 }], templateImage: NEW_IMAGE, latestCreated: 'api-00002',
    });
    try {
      const plan = await adapter.planEnvironment(environment, resources as never);
      expect(plan.planOutput).toContain('so when you apply this change Soldeck first pins it to api-00001 (100%) (no traffic moves) and previews the change again.');
      const error = await adapter.applyEnvironment(environment, plan.planRef).catch(failure => failure);
      expect(error).toBeInstanceOf(PreviewOutdatedError);
      expect(error.message).toBe('Soldeck pinned the traffic of Service api to api-00001 (100%), so its new revision gets none; no traffic moved. '
        + 'Nothing else was applied. Soldeck makes a new preview of the change; review it again.');
      expect(commands).not.toContain('apply');
      expect(cloud.service.traffic).toEqual(pinned(['api-00001', 100]));
    } finally { await cleanup(); }
  });
  it('a never-deployed service (the placeholder image, which Cloud Run reports as a digest) gets the new settings: Cloud Run sends its new revision the traffic', async () => {
    const { adapter, cloud, cleanup } = await setUp('ready', {
      traffic: [{ type: LATEST, percent: 100 }], templateImage: MODULE_PLACEHOLDER_IMAGE, revisions: { 'api-00001': resolved(MODULE_PLACEHOLDER_IMAGE) },
    });
    try {
      const plan = await adapter.planEnvironment(environment, resources as never);
      expect(plan.planOutput).toContain('Its traffic follows the latest revision, so Cloud Run sends it all traffic once it is ready, like a deploy of the same image.');
      expect(plan.planOutput).not.toContain('another image');
      const applied = await adapter.applyEnvironment(environment, plan.planRef);
      expect(applied.serviceRollouts).toEqual([expect.objectContaining({ service: 'api', revision: 'api-00002', outcome: 'moved', percent: 100 })]);
      // Not pinned: it still follows the latest revision, which is the new one and serves.
      expect(cloud.port.setTraffic).not.toHaveBeenCalled();
      expect(cloud.service.traffic).toEqual([{ type: LATEST, percent: 100 }]);
      expect((await cloud.port.readService('', '', 'api', ''))!.trafficStatuses).toEqual([{ type: LATEST, percent: 100, revision: path('api-00002') }]);
    } finally { await cleanup(); }
  });

  it('an unrelated change after a deploy keeps the deployed revision name, so the service has no change and Cloud Run makes no revision', async () => {
    const seen: (string | undefined)[] = [];
    const named = (revision: string | null) => [{ revision, containers: [{ image: OLD_IMAGE }] }];
    const { adapter, cloud, commands, cleanup } = await setUp('ready', {
      revisions: { 'api-deployed': OLD_IMAGE }, noRevision: true,
      show: variables => {
        seen.push(variables.services.api?.revision);
        // With the name kept the service has no change; without it, the plan only clears the name.
        return variables.services.api?.revision === 'api-deployed' ? { format_version: '1.2', planned_values: {}, resource_changes: [] } : {
          format_version: '1.2', planned_values: {}, resource_changes: [{
            mode: 'managed', type: 'google_cloud_run_v2_service', address: 'google_cloud_run_v2_service.services["api"]',
            change: { actions: ['update'], before: { name: 'api', template: named('api-deployed') }, after: { name: 'api', template: named(null) } },
          }],
        };
      },
    });
    Object.assign(cloud.service, { latestReadyRevision: path('api-deployed'), latestCreatedRevision: path('api-deployed'),
      template: { revision: path('api-deployed'), containers: [{ image: OLD_IMAGE }] }, traffic: pinned(['api-deployed', 100]) });
    try {
      const plan = await adapter.planEnvironment(environment, resources as never);
      expect(commands.filter(command => command === 'plan')).toHaveLength(2);
      expect(seen).toEqual([undefined, 'api-deployed']);
      expect(plan.planOutput).not.toContain('gets a new revision');
      await adapter.applyEnvironment(environment, plan.planRef);
      expect(commands).toContain('apply');
      expect([...cloud.revisions.keys()]).toEqual(['api-deployed']);
    } finally { await cleanup(); }
  });

  it('a kept revision name whose service got a newer revision after the preview: nothing is applied, the change is previewed again', async () => {
    const { PreviewOutdatedError } = await import('../packages/core/src/managed-resources');
    const named = (revision: string | null) => [{ revision, containers: [{ image: OLD_IMAGE }] }];
    const { adapter, cloud, commands, cleanup } = await setUp('ready', {
      revisions: { 'api-deployed': OLD_IMAGE }, noRevision: true,
      show: variables => variables.services.api?.revision ? { format_version: '1.2', planned_values: {}, resource_changes: [] } : {
        format_version: '1.2', planned_values: {}, resource_changes: [{
          mode: 'managed', type: 'google_cloud_run_v2_service', address: 'google_cloud_run_v2_service.services["api"]',
          change: { actions: ['update'], before: { name: 'api', template: named('api-deployed') }, after: { name: 'api', template: named(null) } },
        }],
      },
    });
    Object.assign(cloud.service, { latestReadyRevision: path('api-deployed'), latestCreatedRevision: path('api-deployed'),
      template: { revision: path('api-deployed'), containers: [{ image: OLD_IMAGE }] } });
    try {
      const plan = await adapter.planEnvironment(environment, resources as never);
      // Someone changed the service in the Cloud Console: a new revision, and the template no longer has the name.
      cloud.apply('api-00009');
      const error = await adapter.applyEnvironment(environment, plan.planRef).catch(failure => failure);
      expect(error).toBeInstanceOf(PreviewOutdatedError);
      expect(error.message).toContain('Service api has a newer revision in Google Cloud than api-deployed');
      expect(commands).not.toContain('apply');
    } finally { await cleanup(); }
  });
});

/** Two fake services behind one port, each its own fake Cloud Run service. */
function twoServices(a: ReturnType<typeof fakeCloud>, b: ReturnType<typeof fakeCloud>): ServiceRolloutPort {
  const pick = (service: string) => service === 'b' ? b.port : a.port;
  return {
    readService: vi.fn(async (p, r, service, token) => pick(service).readService(p, r, service, token)),
    readRevision: vi.fn(async (p, r, service, revision, token) => pick(service).readRevision(p, r, service, revision, token)),
    setTraffic: vi.fn(async (p, r, service, etag, traffic, token) => pick(service).setTraffic(p, r, service, etag, traffic, token)),
  };
}

describe('review fixes: what counts as a settings change, and when traffic moves', () => {
  it('a plan that only clears the revision name (after a Soldeck deploy named it) is not a settings change', async () => {
    const traffic = pinned(['api-00001', 100]);
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const plan = memoryPlan(traffic);
    const change = plan.resource_changes![0].change as unknown as { before: { template: Record<string, unknown>[] }; after: { template: Record<string, unknown>[] } };
    change.after.template = structuredClone(change.before.template);
    change.before.template[0].revision = 'api-00001';
    expect(await planServiceRollouts(plan, target, cloud.port, 'token')).toEqual([]);
  });

  it('a tag image is not "the same image": traffic stays; the module placeholder image (no user code) is', async () => {
    const tagged = 'europe-docker.pkg.dev/example-project/app/api:latest';
    const traffic = pinned(['api-00001', 100]);
    // Cloud Run reports the digest it resolved the tag to.
    const cloud = fakeCloud({ traffic, templateImage: tagged, revisions: { 'api-00001': resolved(tagged) }, latestReady: 'api-00001' });
    const [tag] = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(tag).toMatchObject({ mode: 'keep', reason: 'tag' });
    expect(describeServiceRollout(tag)).toContain('its image is a tag, not a digest');
    cloud.apply('api-00002');
    expect((await rollOutServiceSettings([tag], context(cloud.port)))[0]).toMatchObject({ outcome: 'kept' });
    expect(cloud.port.setTraffic).not.toHaveBeenCalled();

    const fresh = fakeCloud({ traffic, templateImage: MODULE_PLACEHOLDER_IMAGE, revisions: { 'api-00001': resolved(MODULE_PLACEHOLDER_IMAGE) }, latestReady: 'api-00001' });
    const [placeholder] = await planServiceRollouts(memoryPlan(traffic), target, fresh.port, 'token');
    expect(placeholder).toMatchObject({ mode: 'move' });
    // The placeholder is the module's default image, which Soldeck never overrides.
    const { readFile } = await import('node:fs/promises');
    const variables = await readFile(new URL('../infra/opentofu/serverless-core/variables.tf', import.meta.url), 'utf8');
    expect(variables).toMatch(new RegExp(`variable "service_image" \\{[^}]*default\\s*=\\s*"${MODULE_PLACEHOLDER_IMAGE}"`));
  });

  it('a service on "latest" with no ready revision can be changed: nothing serves, nothing is pinned, Cloud Run sends the new one traffic', async () => {
    const traffic: Traffic[] = [{ type: LATEST, percent: 100 }];
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: {}, latestReady: 'api-00001' });
    delete cloud.service.latestReadyRevision;
    const [rollout] = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(rollout).toMatchObject({ mode: 'follows_latest', nothingServes: true });
    expect(describeServiceRollout(rollout)).toContain('No revision of it is ready now, so nothing serves.');
    expect(await pinServicesBeforeApply([rollout], context(cloud.port))).toEqual([]);
    cloud.apply('api-00002');
    expect((await rollOutServiceSettings([rollout], context(cloud.port)))[0]).toMatchObject({ outcome: 'moved', revision: 'api-00002' });
    expect(cloud.port.setTraffic).not.toHaveBeenCalled();
  });

  it('more than 10 traffic entries after the move: traffic stays and the preview says why', async () => {
    const traffic = pinned(['api-00001', 100, 'stable'], ...Array.from({ length: 9 }, (_, i) => [`api-1000${i}`, 0, `t${i}`] as [string, number, string]));
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const [rollout] = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(rollout).toMatchObject({ mode: 'keep', reason: 'limit' });
    expect(describeServiceRollout(rollout)).toContain("more than 10 traffic entries, Cloud Run's limit");
    cloud.apply('api-00002');
    expect((await rollOutServiceSettings([rollout], context(cloud.port)))[0]).toMatchObject({ outcome: 'kept' });
    expect(cloud.port.setTraffic).not.toHaveBeenCalled();
  });

  it('a staged image: the advice does not suggest promoting a revision without the new settings', async () => {
    const traffic = pinned(['api-00001', 100]);
    const staged = fakeCloud({ traffic, templateImage: NEW_IMAGE, revisions: { 'api-00001': OLD_IMAGE, 'api-00002': NEW_IMAGE }, latestReady: 'api-00002' });
    const [image] = await planServiceRollouts(memoryPlan(traffic), target, staged.port, 'token');
    expect(describeServiceRollout(image)).toContain('send traffic to the new revision in Traffic controls when you are ready to release both. '
      + 'Promoting an earlier staged revision does not carry these settings.');
    staged.apply('api-00003');
    const [kept] = await rollOutServiceSettings([image], context(staged.port));
    expect(kept.sentence).toContain('send traffic to api-00003 in Traffic controls when you are ready to release both. '
      + 'Promoting an earlier staged revision does not carry these settings.');
  });
});

describe('review fixes: applying', () => {
  const latestTwo = () => {
    const a = fakeCloud({ traffic: [{ type: LATEST, percent: 100 }], templateImage: NEW_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001', latestCreated: 'api-00002' });
    const b = fakeCloud({ traffic: [{ type: LATEST, percent: 100 }], templateImage: NEW_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001', latestCreated: 'api-00002' });
    const rollout = (service: string): PlannedServiceRollout => ({
      service, mode: 'keep', reason: 'image', pinFirst: true, image: NEW_IMAGE, previousRevision: 'api-00002',
      baseline: [{ type: 'revision', revision: 'api-00001', percent: 100 }], replaced: [],
    });
    return { a, b, port: twoServices(a, b), rollouts: [rollout('a'), rollout('b')] };
  };

  it('checks every service before pinning any: one still updating stops the apply with nothing pinned', async () => {
    const { a, b, port, rollouts } = latestTwo();
    b.service.reconciling = true;
    await expect(pinServicesBeforeApply(rollouts, context(port))).rejects.toThrow('Service traffic changed or is still reconciling');
    expect(a.trafficChanges).toEqual([]);
    expect(b.trafficChanges).toEqual([]);
  });

  it('a pin that fails after another was made: the error names the pin made and previews again', async () => {
    const { PreviewOutdatedError } = await import('../packages/core/src/managed-resources');
    const { a, b, port, rollouts } = latestTwo();
    vi.mocked(b.port.setTraffic).mockRejectedValueOnce(new Error('Cloud Run refused the traffic change of Service b (HTTP 403).'));
    const error = await pinServicesBeforeApply(rollouts, context(port)).catch(failure => failure);
    expect(error).toBeInstanceOf(PreviewOutdatedError);
    expect(error.message).toBe('Soldeck pinned the traffic of Service a to api-00001 (100%), so its new revision gets none; no traffic moved. '
      + 'Soldeck could not pin the traffic of Service b (Cloud Run refused the traffic change of Service b (HTTP 403)). '
      + 'Nothing else was applied. Soldeck makes a new preview of the change; review it again.');
    expect(a.trafficChanges).toHaveLength(1);
    expect(b.trafficChanges).toEqual([]);
  });

  it('waits for a service that is still updating to settle, then moves traffic', async () => {
    const traffic = pinned(['api-00001', 100]);
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    cloud.apply('api-00002');
    cloud.service.reconciling = true;
    let reads = 0;
    const read = cloud.port.readService;
    cloud.port.readService = vi.fn(async (...args: Parameters<typeof read>) => {
      if ((reads += 1) === 3) cloud.service.reconciling = false;
      return read(...args);
    });
    const [result] = await rollOutServiceSettings(rollouts, { ...context(cloud.port), readyTimeoutMs: 60_000 });
    expect(result).toMatchObject({ outcome: 'moved', revision: 'api-00002' });
    expect(cloud.service.traffic).toEqual(pinned(['api-00002', 100]));
  });

  it('a service that never settles: traffic is not moved, and the change says so', async () => {
    const traffic = pinned(['api-00001', 100]);
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    cloud.apply('api-00002');
    cloud.service.reconciling = true;
    const error = await rollOutServiceSettings(rollouts, context(cloud.port)).catch(failure => failure);
    expect(error).toBeInstanceOf(ServiceRolloutIncompleteError);
    expect(error.results).toMatchObject([{ outcome: 'not_moved', revision: 'api-00002' }]);
    expect(error.message).toContain('Cloud Run was still updating the service after 0 seconds, so Soldeck did not move its traffic. Traffic stays on api-00001 (100%).');
    expect(error.message).not.toContain('succeeded');
    expect(cloud.port.setTraffic).not.toHaveBeenCalled();
  });

  it('a revision still not ready at the time limit, on a service that follows latest: the message says Cloud Run moves it later, with the real limit', async () => {
    const traffic: Traffic[] = [{ type: LATEST, percent: 100 }];
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    cloud.apply('api-00002');
    // Pending: created, not ready yet.
    cloud.service.latestReadyRevision = path('api-00001');
    cloud.revisions.set('api-00002', { name: path('api-00002'), containers: [{ image: OLD_IMAGE }], conditions: [{ type: 'Ready', state: 'CONDITION_PENDING' }] });
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const error = await rollOutServiceSettings(rollouts, { ...context(cloud.port), readyTimeoutMs: 120_000, sleep: async () => { now += 30_000; } })
        .catch(failure => failure);
      expect(error).toBeInstanceOf(ServiceRolloutIncompleteError);
      expect(error.message).toContain('the new revision api-00002 has the new settings but was not ready after 2 minutes. '
        + 'Its traffic follows the latest revision, so Cloud Run sends it the traffic if it becomes ready; until then traffic stays on api-00001 (100%).');
    } finally { clock.mockRestore(); }
  });

  it('a traffic move whose answer was lost but that Cloud Run made counts as moved', async () => {
    const traffic = pinned(['api-00001', 100]);
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    cloud.apply('api-00002');
    const set = cloud.port.setTraffic;
    cloud.port.setTraffic = vi.fn(async (...args: Parameters<typeof set>) => { await set(...args); throw new Error('The connection was reset.'); });
    const [result] = await rollOutServiceSettings(rollouts, context(cloud.port));
    expect(result).toMatchObject({ outcome: 'moved', percent: 100 });
    expect(cloud.service.traffic).toEqual(pinned(['api-00002', 100]));
  });

  it('a traffic move that failed while someone else changed the traffic: Soldeck says it could not confirm the move', async () => {
    const traffic = pinned(['api-00001', 100]);
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001' });
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    cloud.apply('api-00002');
    cloud.port.setTraffic = vi.fn(async () => {
      cloud.service.traffic = pinned(['api-00001', 50], ['api-00002', 50]);
      cloud.service.trafficStatuses = cloud.service.traffic;
      throw new Error('Cloud Run refused the traffic change of Service api (HTTP 412).');
    });
    const error = await rollOutServiceSettings(rollouts, context(cloud.port)).catch(failure => failure);
    expect(error).toBeInstanceOf(ServiceRolloutIncompleteError);
    expect(error.results).toMatchObject([{ outcome: 'not_moved' }]);
    expect(error.message).toContain('Soldeck could not confirm the traffic move to the new revision api-00002 (Cloud Run refused the traffic change of Service api (HTTP 412)). '
      + 'Check its traffic in Traffic controls.');
  });
});

describe('live-check fixes: a revision that fails once it gets traffic', () => {
  const slow = (port: ServiceRolloutPort, paused: string[] = []) => ({ ...context(port, paused), readyTimeoutMs: 60_000 });

  it('pinned traffic: Soldeck waits until Cloud Run serves the new revision, and when it fails puts the traffic back and ends the change failed', async () => {
    const traffic = pinned(['api-00001', 100]);
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001', failOnTraffic: ['api-00002'] });
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    cloud.apply('api-00002');
    const error = await rollOutServiceSettings(rollouts, slow(cloud.port)).catch(failure => failure);
    expect(error).toBeInstanceOf(ServiceRolloutIncompleteError);
    expect(error.results).toMatchObject([{ service: 'api', revision: 'api-00002', outcome: 'not_ready' }]);
    expect(error.message).toContain('Service api: the new revision api-00002 became ready but failed once it got traffic: Failed to access secret');
    expect(error.message).toContain('Soldeck put the traffic back on api-00001 (100%), which keeps the earlier settings. The settings are applied: correct them');
    expect(cloud.service.traffic).toEqual(pinned(['api-00001', 100]));
  });

  it('traffic that follows the latest revision: when the new revision fails once Cloud Run routes to it, Soldeck pins the traffic back', async () => {
    const traffic: Traffic[] = [{ type: LATEST, percent: 100 }];
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE }, latestReady: 'api-00001', failOnTraffic: ['api-00002'] });
    const rollouts = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(await pinServicesBeforeApply(rollouts, context(cloud.port))).toEqual([]);
    cloud.apply('api-00002');
    const error = await rollOutServiceSettings(rollouts, slow(cloud.port)).catch(failure => failure);
    expect(error).toBeInstanceOf(ServiceRolloutIncompleteError);
    expect(error.message).toContain('Soldeck put the traffic back on api-00001 (100%) (pinned: it followed the latest revision)');
    expect(cloud.service.traffic).toEqual(pinned(['api-00001', 100]));
  });

  /** Traffic set to api-00002, which failed once it got traffic; Cloud Run still serves api-00001. */
  function stuck(traffic: Traffic[]) {
    const cloud = fakeCloud({ traffic, templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE, 'api-00002': OLD_IMAGE }, latestReady: 'api-00002' });
    cloud.revisions.get('api-00002')!.conditions = [{ type: 'Ready', state: 'CONDITION_FAILED', message: SECRET_FAILURE }];
    cloud.service.trafficStatuses = traffic[0].type === LATEST ? [{ type: LATEST, revision: path('api-00001'), percent: 100 }] : pinned(['api-00001', 100]);
    cloud.service.terminalCondition = { type: 'Ready', state: 'CONDITION_FAILED', message: "Revision 'api-00002' is not ready and cannot serve traffic." };
    return cloud;
  }

  it('the next preview says the configured revision failed and what Cloud Run serves, never that it "serves now"; correcting the settings applies and moves traffic', async () => {
    const traffic = pinned(['api-00002', 100]);
    const cloud = stuck(traffic);
    const [rollout] = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(rollout).toMatchObject({ mode: 'move', failed: { revisions: ['api-00002'], effective: [{ revision: 'api-00001', percent: 100 }] } });
    const sentence = describeServiceRollout(rollout);
    expect(sentence).toContain('Its traffic is set to api-00002 (100%), but api-00002 failed (Failed to access secret');
    expect(sentence).toContain('so Cloud Run serves api-00001 (100%) instead.');
    expect(sentence).toContain('Soldeck sends it the 100% that api-00002 (100%) is set to (same image)');
    expect(sentence).toContain('If it does not become ready, Cloud Run keeps serving api-00001 (100%).');
    expect(sentence).not.toContain('serves now');

    // The apply-time check accepts what the preview said.
    const fetchLive = (async () => Response.json(await cloud.port.readService('', '', 'api', ''))) as unknown as typeof fetch;
    await expect(checkStructuralServiceTraffic(memoryPlan(traffic), 'example-project', 'europe-west1', 'token', fetchLive, [rollout])).resolves.toBeUndefined();

    cloud.apply('api-00003');
    const [result] = await rollOutServiceSettings([rollout], context(cloud.port));
    expect(result).toMatchObject({ outcome: 'moved', revision: 'api-00003', percent: 100 });
    expect(cloud.service.traffic).toEqual(pinned(['api-00003', 100]));
  });

  it('a revision that failed after the preview: the apply asks for a new preview instead of the reconcile refusal', async () => {
    const { PreviewOutdatedError } = await import('../packages/core/src/managed-resources');
    const traffic = pinned(['api-00002', 100]);
    const cloud = stuck(traffic);
    const fetchLive = (async () => Response.json(await cloud.port.readService('', '', 'api', ''))) as unknown as typeof fetch;
    const error = await checkStructuralServiceTraffic(memoryPlan(traffic), 'example-project', 'europe-west1', 'token', fetchLive, []).catch(failure => failure);
    expect(error).toBeInstanceOf(PreviewOutdatedError);
    expect(error.message).toContain('Cloud Run serves other revisions of Service api than its traffic is set to');
  });

  it('a service that follows the latest revision, whose latest revision failed: the preview says so', async () => {
    const traffic: Traffic[] = [{ type: LATEST, percent: 100 }];
    const cloud = stuck(traffic);
    const [rollout] = await planServiceRollouts(memoryPlan(traffic), target, cloud.port, 'token');
    expect(rollout).toMatchObject({ mode: 'follows_latest', failed: { revisions: ['api-00002'] } });
    expect(describeServiceRollout(rollout)).toContain('but api-00002 failed (Failed to access secret');
    expect(describeServiceRollout(rollout)).toContain('If it does not become ready, Cloud Run keeps serving api-00001 (100%).');
  });
});

describe('live-check fixes: the deployed revision name', () => {
  const named = (revision: string | null, memory = '512Mi') => [{ revision, containers: [{ image: OLD_IMAGE, resources: [{ limits: { memory } }] }] }];
  const plan = (before: unknown, after: unknown): TofuPlanView => ({ format_version: '1.2', planned_values: {}, resource_changes: [{
    mode: 'managed', type: 'google_cloud_run_v2_service', address: 'google_cloud_run_v2_service.services["svc-1"]',
    change: { actions: ['update'], before: { name: 'api', template: before }, after: { name: 'api', template: after } },
  }] });

  it('only a plan that clears just the name keeps it; a real settings change gets a fresh name from Cloud Run', () => {
    expect(revisionNameOnlyServices(plan(named('api-deployed'), named(null)))).toEqual(new Map([['svc-1', 'api-deployed']]));
    expect(revisionNameOnlyServices(plan(named('api-deployed'), named(null, '1Gi')))).toEqual(new Map());
    expect(revisionNameOnlyServices(plan(named(null), named(null)))).toEqual(new Map());
  });

  it('applies a kept name only while that revision is still the newest', async () => {
    const cloud = fakeCloud({ traffic: pinned(['api-deployed', 100]), templateImage: OLD_IMAGE, revisions: { 'api-deployed': OLD_IMAGE }, latestReady: 'api-deployed' });
    cloud.service.template = { revision: path('api-deployed'), containers: [{ image: OLD_IMAGE }] };
    const variables = JSON.stringify({ services: { 'svc-1': { name: 'api', revision: 'api-deployed' }, other: { name: 'other' } } });
    await expect(checkKeptRevisionNames(variables, context(cloud.port))).resolves.toBeUndefined();
    cloud.apply('api-00002');
    await expect(checkKeptRevisionNames(variables, context(cloud.port))).rejects.toThrow('has a newer revision in Google Cloud than api-deployed');
  });
});

describe('second live-check fixes', () => {
  it('traffic moved by hand to a revision that failed on a service that followed latest: Cloud Run keeps a "latest" entry naming the old revision; preview and apply agree', async () => {
    const cloud = fakeCloud({ traffic: [{ type: LATEST, percent: 100 }], templateImage: OLD_IMAGE, revisions: { 'api-00001': OLD_IMAGE },
      latestReady: 'api-00001', failOnTraffic: ['api-00002'] });
    // The bind fails before Cloud Run routes to it; then someone sends it the traffic in Traffic controls or gcloud.
    cloud.apply('api-00002', 'failed');
    await cloud.port.setTraffic('', '', 'api', cloud.service.etag!, [{ type: 'revision', revision: 'api-00002', percent: 100 }], '').catch(() => undefined);
    const live = (await cloud.port.readService('', '', 'api', ''))!;
    expect(live.traffic).toEqual(pinned(['api-00002', 100]));
    expect(live.trafficStatuses).toEqual([{ type: LATEST, percent: 100, revision: path('api-00001') }]);

    const plan = memoryPlan(pinned(['api-00002', 100]));
    const [rollout] = await planServiceRollouts(plan, target, cloud.port, 'token');
    expect(describeServiceRollout(rollout)).toContain('so Cloud Run serves api-00001 (100%) instead.');
    // The runner's apply-time check reads through the same port.
    await expect(checkStructuralServiceTraffic(plan, 'example-project', 'europe-west1', 'token', cloud.port, [rollout])).resolves.toBeUndefined();

    cloud.apply('api-00003');
    const [result] = await rollOutServiceSettings([rollout], context(cloud.port));
    expect(result).toMatchObject({ outcome: 'moved', revision: 'api-00003', percent: 100 });
    // Activity never says the failed revision served.
    expect(result.sentence).toBe('Service api: Soldeck sent the new revision api-00003 the 100% that was set on api-00002, '
      + 'which had failed (Cloud Run was serving api-00001 (100%)).');
    expect(cloud.service.traffic).toEqual(pinned(['api-00003', 100]));
  });
});
