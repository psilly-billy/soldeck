import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { describeLiveService } from '../apps/worker/src/gcp-adoption-reader';
import { FakeResourceAdoptionAdapter } from '../apps/worker/src/fakes/resource-adoption-adapter';
import { runResourceAdoptionWorker } from '../apps/worker/src/resource-adoption-worker';
import { StateBucketClaimCheck } from '../apps/worker/src/resource-claim-check';
import { fixedStateLocation } from '../apps/worker/src/state-location';
import { GcsStructuralArtifactStore } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import {
  CLAIM_CHECK_FAILED_REFUSAL, CLAIM_LABELS_CHANGED_REFUSAL, CLAIM_NAME_MISMATCH_REFUSAL, CLAIM_NOT_ORPHAN_REFUSAL,
  CLAIM_UNSUPPORTED_TYPE_REFUSAL, FOREIGN_INSTALL_CODE, FOREIGN_INSTALL_REFUSAL, claimLiveInstallRefusal,
  decideClaimLiveCheck, type OwnershipChange, type OwnershipChangeStatus, type ResourceClaimRecord,
} from '../packages/core/src';
import { applications, DEFAULT_ORGANIZATION_ID, managedResources, resourceAdoption } from '../packages/db/src';
import { projectApiUsage } from '../packages/db/src/apis';
import { classifySoldeckLabelled } from '../packages/db/src/external-resources';
import { getInstallIdentity } from '../packages/db/src/install-identity';
import { createHarness } from './harness';

const org = DEFAULT_ORGANIZATION_ID;
const admin = { organizationId: org, actor: 'admin@example.test' };
const operator = { ...admin, actor: 'operator@example.test' };
const projectId = 'claim-test-project';
const adapter = new FakeResourceAdoptionAdapter();
let storageFails = false;
const store = new InMemoryStructuralArtifactStore(() => (storageFails ? new Error('GCS is unreachable.') : undefined));
let harness: Awaited<ReturnType<typeof createHarness>>;
let target: string;
let ownInstallId: string;
const otherInstall = '6f1c2e3d-0000-4000-8000-00000000abcd';

beforeAll(async () => {
  harness = await createHarness();
  target = (await harness.targets.register({ projectId, displayName: 'Claim', defaultRegion: 'us-central1' })).id;
  ownInstallId = (await getInstallIdentity(harness.pool)).installId;
  await runResourceAdoptionWorker(harness.pool, harness.boss, adapter,
    new StateBucketClaimCheck(harness.pool, fixedStateLocation('claim-state', store)));
}, 30_000);
afterAll(async () => { await harness?.close(); }, 20_000);

type Labels = Record<string, string>;
const otherLabels = (env: string, install: string | null = otherInstall): Labels => ({
  'managed-by': 'soldeck', 'soldeck-org': org, 'soldeck-env': env, ...(install ? { 'soldeck-install': install } : {}),
});

async function setup(name: string, options: { labels?: Labels; soldeckInstall?: string | null; type?: string } = {}) {
  const app = applications(harness.pool, org);
  const application = await app.createApplication({ name: 'App ' + name });
  const environment = await app.createEnvironment(application.id, { name, protectionTier: 'standard', cloudTargetId: target });
  const labelEnv = randomUUID();
  const labels = options.labels ?? otherLabels(labelEnv);
  const soldeckInstall = options.soldeckInstall === undefined ? 'other' : options.soldeckInstall;
  const metadata = { labels, ...(soldeckInstall ? { soldeckInstall } : {}),
    ...(labels['soldeck-install'] ? { soldeckInstallId: labels['soldeck-install'] } : {}) };
  const { rows: [external] } = await harness.pool.query<{ id: string }>(`INSERT INTO external_resources
    (organization_id, cloud_target_id, resource_type, native_name, region, metadata)
    VALUES ($1,$2,$3,$4,'us-central1',$5) RETURNING id`, [org, target, options.type ?? 'service', name, metadata]);
  adapter.labels.set(name, labels);
  const service = resourceAdoption(harness.pool, harness.boss, admin);
  async function wait(id: string, status: OwnershipChangeStatus) {
    await expect.poll(async () => (await service.read(id)).status, { timeout: 10_000 }).toBe(status);
    return service.read(id);
  }
  return { environment, external: external.id, labelEnv: labels['soldeck-env'] ?? labelEnv, labels, service, wait };
}

async function putMarker(environmentId: string, installId: string, lastAppliedAt = '2026-11-30T09:00:00.000Z') {
  await store.putImmutable(`soldeck/${org}/${environmentId}/install.json`, Buffer.from(JSON.stringify({
    installId, environmentId, writtenAt: lastAppliedAt, lastAppliedAt,
  })));
}

async function claimAudit(changeOrExternal: string) {
  const { rows } = await harness.pool.query<{ action: string; outcome: string; actor: string; details: Record<string, unknown> }>(
    `SELECT action, outcome, actor, details FROM audit_log WHERE action LIKE 'resource_claim_%'
       AND (details->>'ownershipChangeId' = $1 OR details->>'externalResourceId' = $1) ORDER BY id`, [changeOrExternal]);
  return rows;
}

describe('decideClaimLiveCheck', () => {
  const own = new Set(['own-install']);
  const empty = { bucketsChecked: ['b'], markers: [], unreadableMarker: false, stateObjectFound: false };
  it('refuses a live marker of another install, an unreadable marker, and a failed read', () => {
    const live = decideClaimLiveCheck({ labelInstallId: null, owner: 'other_install' },
      { ...empty, markers: [{ installId: otherInstall, lastAppliedAt: '2026-11-30T09:00:00Z' }] }, own);
    expect(live).toMatchObject({ outcome: 'live_install', allowed: false, markerInstallId: otherInstall });
    expect(live.message).toBe('Another Soldeck install (install 6f1c2e3d, last applied 2026-11-30) still manages this resource\'s environment. ' +
      'Claim it only after that install is shut down for good. An install gives up an environment when it tears that environment down.');
    expect(decideClaimLiveCheck({ labelInstallId: null, owner: 'other_install' }, { ...empty, unreadableMarker: true }, own))
      .toMatchObject({ outcome: 'unreadable_marker', allowed: false });
    expect(decideClaimLiveCheck({ labelInstallId: null, owner: 'other_install' }, { error: true }, own))
      .toMatchObject({ outcome: 'check_failed', allowed: false, message: CLAIM_CHECK_FAILED_REFUSAL });
  });
  it('allows no marker (with or without a label) and says what it knows', () => {
    expect(decideClaimLiveCheck({ labelInstallId: otherInstall, owner: 'other_install' }, empty, own))
      .toMatchObject({ outcome: 'no_live_install', allowed: true });
    const unknown = decideClaimLiveCheck({ labelInstallId: null, owner: 'other_install' }, { ...empty, stateObjectFound: true }, own);
    expect(unknown).toMatchObject({ outcome: 'cannot_tell', allowed: true, stateObjectFound: true });
    expect(unknown.message).toContain('cannot tell whether the install that made it is still running');
    expect(unknown.message).toContain('records for that environment are still in the bucket');
    expect(decideClaimLiveCheck({ labelInstallId: 'own-install', owner: 'this_install_unrecorded' },
      { ...empty, markers: [{ installId: 'own-install', lastAppliedAt: '' }] }, own)).toMatchObject({ outcome: 'own_install', allowed: true });
  });
});

describe('This is mine (claim an orphaned resource)', () => {
  it('needs the exact typed name, and only applies to another install\'s supported resources', async () => {
    const subject = await setup('claim-gates');
    // No Soldeck role check: a former "operator" reaches the typed-name check like anyone else.
    const asOperator = resourceAdoption(harness.pool, harness.boss, operator);
    await expect(asOperator.claim(subject.external, randomUUID(), subject.environment.id, 'wrong-name'))
      .rejects.toMatchObject({ status: 400, message: CLAIM_NAME_MISMATCH_REFUSAL });
    await expect(subject.service.claim(subject.external, randomUUID(), subject.environment.id, ''))
      .rejects.toMatchObject({ status: 400, message: CLAIM_NAME_MISMATCH_REFUSAL });
    await expect(subject.service.claim(subject.external, randomUUID(), subject.environment.id, 'Claim-Gates'))
      .rejects.toMatchObject({ status: 400, message: CLAIM_NAME_MISMATCH_REFUSAL });
    const refusals = await claimAudit(subject.external);
    expect(refusals.at(-1)).toMatchObject({ action: 'resource_claim_refused', outcome: 'refused', actor: admin.actor,
      details: { reason: CLAIM_NAME_MISMATCH_REFUSAL, labelEnvironmentId: subject.labelEnv, label: 'This is mine' } });

    const database = await setup('claim-db', { type: 'database' });
    await expect(database.service.claim(database.external, randomUUID(), database.environment.id, 'claim-db'))
      .rejects.toMatchObject({ status: 409, message: CLAIM_UNSUPPORTED_TYPE_REFUSAL });
    const plain = await setup('claim-plain', { labels: {}, soldeckInstall: null });
    await expect(plain.service.claim(plain.external, randomUUID(), plain.environment.id, 'claim-plain'))
      .rejects.toMatchObject({ status: 409, message: CLAIM_NOT_ORPHAN_REFUSAL });
  }, 20_000);

  it('keeps refusing ordinary adoption of another install\'s resource, on the server and in the worker', async () => {
    const subject = await setup('claim-adopt-refused');
    await expect(subject.service.adopt(subject.external, randomUUID(), subject.environment.id))
      .rejects.toMatchObject({ status: 409, code: FOREIGN_INSTALL_CODE, message: FOREIGN_INSTALL_REFUSAL });
    const identity = { projectId, region: 'us-central1', nativeName: 'x' };
    const service = { name: `projects/${projectId}/locations/us-central1/services/x`, uid: 'u', etag: 'e', labels: subject.labels };
    expect(describeLiveService(identity, service).limitations).toContainEqual(
      { field: 'labels', severity: 'blocking', explanation: FOREIGN_INSTALL_REFUSAL });
    // A claim lifts that only for the labels it recorded.
    const claim = { labelEnvironmentId: subject.labelEnv, labelInstallId: otherInstall };
    expect(describeLiveService(identity, service, claim).limitations.filter(item => item.field === 'labels'))
      .toEqual([{ field: 'labels', severity: 'preserved', explanation: 'Service labels will stay in Cloud Run.' }]);
    expect(describeLiveService(identity, service, { ...claim, labelEnvironmentId: randomUUID() }).limitations)
      .toContainEqual({ field: 'labels', severity: 'blocking', explanation: CLAIM_LABELS_CHANGED_REFUSAL });
  });

  it('claims another install\'s resource when no live install is detected, and it leaves the other-install list', async () => {
    const subject = await setup('claim-no-marker');
    await store.putImmutable(`soldeck/${org}/${subject.labelEnv}/default.tfstate`, Buffer.from('{}'));
    const change = await subject.service.claim(subject.external, randomUUID(), subject.environment.id, 'claim-no-marker');
    const planned = await subject.wait(change.id, 'awaiting_confirmation');
    expect(planned.preview).toMatchObject({ canConfirm: true, imports: 1,
      claim: { record: { labelEnvironmentId: subject.labelEnv, labelInstallId: otherInstall, owner: 'other_install',
        claimedBy: admin.actor, confirmationVerified: true, targetEnvironmentName: 'claim-no-marker' },
      liveCheck: { outcome: 'no_live_install', allowed: true, stateObjectFound: true, bucketsChecked: ['claim-state'] } } });
    expect(planned.preview?.claim?.liveCheck.message).toContain('No live Soldeck install was detected: install 6f1c2e3d');
    // Before the claim, the other-install API lock counts it.
    const before = await projectApiUsage(harness.pool, projectId);
    await subject.service.transition(change.id, 'confirm', { previewDigest: planned.previewDigest! });
    await subject.wait(change.id, 'succeeded');
    const resources = managedResources(harness.pool, harness.boss, admin);
    expect(await resources.listForEnvironment(subject.environment.id)).toMatchObject([{ name: 'claim-no-marker' }]);
    const { rowCount } = await harness.pool.query('SELECT 1 FROM external_resources WHERE id = $1', [subject.external]);
    expect(rowCount).toBe(0);
    // The next sync does not bring it back as another install's.
    const scanned = { resourceType: 'service' as const, nativeName: 'claim-no-marker', region: 'us-central1', status: 'ready',
      metadata: { labels: subject.labels } };
    expect(await classifySoldeckLabelled(harness.pool, [scanned], { projectId })).toEqual([]);
    expect(await classifySoldeckLabelled(harness.pool, [scanned])).toHaveLength(1);
    // The other-install API lock no longer counts it, even if a stale row for it were stored again.
    const after = await projectApiUsage(harness.pool, projectId);
    expect(after.otherInstall!.services).toBe(before.otherInstall!.services - 1);
    await harness.pool.query(`INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, metadata)
      VALUES ($1, $2, 'service', 'claim-no-marker', 'us-central1', $3)`, [org, target, { labels: subject.labels, soldeckInstall: 'other' }]);
    expect((await projectApiUsage(harness.pool, projectId)).otherInstall!.services).toBe(after.otherInstall!.services);
    expect((await claimAudit(change.id)).map(row => [row.action, row.outcome])).toEqual([
      ['resource_claim_requested', 'requested'], ['resource_claim_completed', 'succeeded'],
    ]);
  }, 30_000);

  it('refuses when another install\'s marker names the environment (before planning and again before importing)', async () => {
    const subject = await setup('claim-live');
    await putMarker(subject.labelEnv, otherInstall);
    const change = await subject.service.claim(subject.external, randomUUID(), subject.environment.id, 'claim-live');
    const failed = await subject.wait(change.id, 'failed');
    expect(failed.errorMessage).toBe(claimLiveInstallRefusal(otherInstall, '2026-11-30T09:00:00.000Z'));
    await vi.waitFor(async () => {
      expect((await claimAudit(change.id)).map(row => [row.action, row.outcome]))
        .toEqual([['resource_claim_requested', 'requested'], ['resource_claim_refused', 'refused']]);
    }, { timeout: 10_000 });

    // A marker that appears after the preview is caught right before importing.
    const late = await setup('claim-late');
    const second = await late.service.claim(late.external, randomUUID(), late.environment.id, 'claim-late');
    const planned = await late.wait(second.id, 'awaiting_confirmation');
    await putMarker(late.labelEnv, otherInstall);
    await late.service.transition(second.id, 'confirm', { previewDigest: planned.previewDigest! });
    const refused = await late.wait(second.id, 'failed');
    expect(refused.errorMessage).toBe(claimLiveInstallRefusal(otherInstall, '2026-11-30T09:00:00.000Z'));
    expect(await managedResources(harness.pool, harness.boss, admin).listForEnvironment(late.environment.id)).toEqual([]);
    // The refusal is audited just after the change is marked failed, so wait for the row rather than race it.
    await vi.waitFor(async () => {
      expect((await claimAudit(second.id)).at(-1)).toMatchObject({ action: 'resource_claim_refused', details: { phase: 'execute', liveCheck: { outcome: 'live_install' } } });
    }, { timeout: 10_000 });
  }, 30_000);

  it('refuses when the state bucket cannot be read', async () => {
    const subject = await setup('claim-check-fails');
    storageFails = true;
    try {
      const change = await subject.service.claim(subject.external, randomUUID(), subject.environment.id, 'claim-check-fails');
      expect((await subject.wait(change.id, 'failed')).errorMessage).toBe(CLAIM_CHECK_FAILED_REFUSAL);
    } finally {
      storageFails = false;
    }
  }, 20_000);

  it('allows a resource with no install label and no marker, saying Soldeck cannot tell', async () => {
    const env = randomUUID();
    const subject = await setup('claim-pre-install-id', { labels: otherLabels(env, null) });
    const change = await subject.service.claim(subject.external, randomUUID(), subject.environment.id, 'claim-pre-install-id');
    const planned = await subject.wait(change.id, 'awaiting_confirmation');
    expect(planned.preview?.claim?.liveCheck).toMatchObject({ outcome: 'cannot_tell', allowed: true });
    await subject.service.transition(change.id, 'cancel');
  }, 20_000);

  it('allows this install\'s own unrecorded resource', async () => {
    const env = randomUUID();
    const subject = await setup('claim-unrecorded', { labels: otherLabels(env, ownInstallId), soldeckInstall: 'this_unrecorded' });
    await putMarker(env, ownInstallId);
    const change = await subject.service.claim(subject.external, randomUUID(), subject.environment.id, 'claim-unrecorded');
    const planned = await subject.wait(change.id, 'awaiting_confirmation');
    expect(planned.preview?.claim).toMatchObject({ record: { owner: 'this_install_unrecorded', labelInstallId: ownInstallId },
      liveCheck: { outcome: 'own_install', allowed: true } });
    await subject.service.transition(change.id, 'confirm', { previewDigest: planned.previewDigest! });
    await subject.wait(change.id, 'succeeded');
  }, 25_000);

  it('asks first before targeting an environment in install conflict; the worker honours the answer', async () => {
    const subject = await setup('claim-conflict');
    await harness.pool.query(`INSERT INTO environment_install_conflicts (organization_id, environment_id, kind, other_install_id)
      VALUES ($1, $2, 'state_marker', $3)`, [org, subject.environment.id, otherInstall]);
    await expect(subject.service.claim(subject.external, randomUUID(), subject.environment.id, 'claim-conflict'))
      .rejects.toMatchObject({ status: 409, code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'copied_database' })] });
    expect((await harness.pool.query('SELECT 1 FROM resource_ownership_changes WHERE environment_id = $1',
      [subject.environment.id])).rowCount).toBe(0);
    const change = await subject.service.claim(subject.external, randomUUID(), subject.environment.id, 'claim-conflict',
      new Set(['copied_database']));
    expect((await harness.pool.query<{ confirmed_overrides: string[] }>(
      'SELECT confirmed_overrides FROM resource_ownership_changes WHERE id = $1', [change.id])).rows[0].confirmed_overrides)
      .toEqual(['copied_database']);
    const planned = await subject.wait(change.id, 'awaiting_confirmation');
    expect(planned.errorMessage).toBeNull();
  }, 20_000);
});

describe('the conventional records bucket (<project>-soldeck-state) in the claim check', () => {
  // Cloud Storage's JSON API answers for objects.list (modelled on the documented error format and
  // on the answers seen live): a bucket that does not exist is 404 notFound; a bucket the account
  // may not read is 403 forbidden. Both arrive here through the real GcsStructuralArtifactStore.
  const missingBucket = { error: { code: 404, message: 'The specified bucket does not exist.',
    errors: [{ message: 'The specified bucket does not exist.', domain: 'global', reason: 'notFound' }] } };
  const forbiddenBucket = { error: { code: 403,
    message: 'someone@example.com does not have storage.objects.list access to the Google Cloud Storage bucket. ' +
      "Permission 'storage.objects.list' denied on resource (or it may not exist).",
    errors: [{ message: 'someone@example.com does not have storage.objects.list access to the Google Cloud Storage bucket.',
      domain: 'global', reason: 'forbidden' }] } };
  const conventionalAnswering = (status: number, body: unknown) => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=UTF-8' } });
    }) as typeof fetch;
    const bucket = `${projectId}-soldeck-state`;
    return { urls, projectBucket: () => ({ bucket, store: new GcsStructuralArtifactStore(bucket, async () => 'test-token', fetchImpl) }) };
  };
  const recordsStore = new InMemoryStructuralArtifactStore();
  const change = { organizationId: org, cloudTargetId: 'target-1', identity: { projectId } } as unknown as OwnershipChange;
  const claim = (labelEnvironmentId: string) =>
    ({ labelEnvironmentId, labelInstallId: otherInstall, owner: 'other_install' }) as unknown as ResourceClaimRecord;

  it('skips a conventional bucket that does not exist (HTTP 404) and still decides on the buckets that do', async () => {
    const google = conventionalAnswering(404, missingBucket);
    const check = new StateBucketClaimCheck(harness.pool, fixedStateLocation('claim-records', recordsStore), null, google.projectBucket);
    const free = await check.check(change, claim('env-free'));
    expect(free).toMatchObject({ outcome: 'no_live_install', allowed: true });
    expect(google.urls).toHaveLength(1);
    expect(google.urls[0]).toContain(`/storage/v1/b/${projectId}-soldeck-state/o?`);

    // A live marker of another install in the bucket that exists still refuses the claim.
    await recordsStore.putImmutable(`soldeck/${org}/env-live/install.json`, Buffer.from(JSON.stringify({
      installId: otherInstall, environmentId: 'env-live', writtenAt: '2026-11-30T09:00:00.000Z', lastAppliedAt: '2026-11-30T09:00:00.000Z',
    })));
    expect(await check.check(change, claim('env-live'))).toMatchObject({ outcome: 'live_install', allowed: false, markerInstallId: otherInstall });
  });

  it('does not skip a conventional bucket it may not read (HTTP 403): the claim is refused, never decided blind', async () => {
    const google = conventionalAnswering(403, forbiddenBucket);
    const check = new StateBucketClaimCheck(harness.pool, fixedStateLocation('claim-records', recordsStore), null, google.projectBucket);
    expect(await check.check(change, claim('env-free'))).toMatchObject({ outcome: 'check_failed', allowed: false, message: CLAIM_CHECK_FAILED_REFUSAL });
  });
});
