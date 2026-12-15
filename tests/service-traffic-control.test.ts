import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { GcpDay2OperationsAdapter } from '../packages/gcp/src/gcp-day2-operations-adapter';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';
import {
  CloudRunOperationNotFoundError,
  desiredTrafficConfigurationsMatch,
  effectiveTrafficMatches,
  mergePreservedTrafficTags,
  parseServiceTrafficTargets,
  prepareServiceTraffic,
  settledServiceTrafficMatches,
  trafficAllocationsMatch,
  type ServiceTrafficTarget,
} from '../packages/core/src/operations';
import { FakeDay2OperationsAdapter } from '../packages/core/src/fakes/operations';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { hasActiveServiceTrafficOperation } from '../packages/db/src/deployments';
import { DAY2_OPERATION_QUEUE, day2Operations, runOperationsWorker } from '../packages/db/src/operations';
import { createOperationHandler } from '../apps/web/src/operations-api';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const target = (revision: string, percent = 100, tag?: string): ServiceTrafficTarget =>
  ({ type: 'revision', revision, percent, ...(tag ? { tag } : {}) });
const previous = target('checkout-00001');
const next = target('checkout-00002');
const canary = target('checkout-00003', 0, 'canary');

test('validates pinned traffic and compares resolved latest traffic and tags', () => {
  expect(parseServiceTrafficTargets([target('checkout-00001', 60), target('checkout-00002', 40)])).toHaveLength(2);
  expect(() => parseServiceTrafficTargets([target('checkout-00001', 90)])).toThrow('total 100');
  expect(() => parseServiceTrafficTargets([target('checkout-00001', 50, 'canary'), target('checkout-00002', 50, 'canary')])).toThrow('unique');
  expect(() => parseServiceTrafficTargets([{ ...next, tag: 'Bad-Tag' }])).toThrow('Invalid traffic allocation');
  expect(mergePreservedTrafficTags([next], [target(previous.revision, 100, 'prod'), canary])).toEqual([next, target(previous.revision, 0, 'prod'), canary]);
  const latest = [{ type: 'latest' as const, percent: 100 }, canary];
  expect(trafficAllocationsMatch(latest, [canary, previous], previous.revision)).toBe(true);
  expect(trafficAllocationsMatch(latest, [previous], previous.revision)).toBe(false);
  expect(trafficAllocationsMatch(latest, [previous, canary], next.revision)).toBe(false);
  expect(trafficAllocationsMatch(
    [{ type: 'latest', percent: 40 }, { ...previous, percent: 60 }],
    [previous],
    previous.revision,
  )).toBe(true);
});

test('requires settled and explicitly pinned desired traffic even when effective traffic matches', () => {
  const live = { readyRevisions: [next.revision], latestReadyRevision: next.revision,
    desiredTraffic: [next, canary], effectiveTraffic: [next, canary] };
  expect(settledServiceTrafficMatches([next, canary], live)).toBe(true);
  expect(settledServiceTrafficMatches([next, canary], { ...live, reconciling: true })).toBe(false);
  expect(settledServiceTrafficMatches([next, canary], {
    ...live, desiredTraffic: [{ ...next, type: 'latest' }, canary],
  })).toBe(false);
  expect(settledServiceTrafficMatches([next, canary], { ...live, desiredTraffic: [next] })).toBe(false);
  expect(settledServiceTrafficMatches([next, canary], { ...live, effectiveTraffic: [next] })).toBe(false);
});

test('accepts coalesced effective routing, preserves exact configured history, and rejects moved or lost tags', () => {
  const pinned = [previous, target(previous.revision, 0, 'preview'), target(previous.revision, 0, 'blue')];
  const coalesced = [target(previous.revision, 100, 'preview'), target(previous.revision, 0, 'blue')];
  const live = {
    etag: 'before', reconciling: false, latestReadyRevision: previous.revision, readyRevisions: [previous.revision, next.revision],
    desiredTraffic: pinned, effectiveTraffic: coalesced,
  };
  expect(effectiveTrafficMatches(pinned, coalesced)).toBe(true);
  expect(effectiveTrafficMatches(pinned, [target(previous.revision, 100, 'preview'), target(previous.revision, 100, 'blue')])).toBe(true);
  expect(effectiveTrafficMatches(pinned, [target(previous.revision, 100, 'preview')])).toBe(false);
  expect(effectiveTrafficMatches(pinned, [target(previous.revision, 100, 'preview'), target(next.revision, 0, 'blue')])).toBe(false);
  expect(effectiveTrafficMatches(pinned, [
    target(previous.revision, 90, 'preview'), target(previous.revision, 0, 'blue'), target(next.revision, 10),
  ])).toBe(false);
  expect(desiredTrafficConfigurationsMatch(pinned, coalesced)).toBe(false);
  expect(settledServiceTrafficMatches(pinned, live)).toBe(true);
  expect(settledServiceTrafficMatches(pinned, { ...live, desiredTraffic: coalesced })).toBe(false);
  const input = {
    operationId: 'traffic-history', organizationId: DEFAULT_ORGANIZATION_ID, ownership: 'managed' as const,
    operationType: 'service_traffic_update' as const, resourceId: 'history', nativeName: 'checkout',
    projectId: 'project', region: 'europe-west1', desiredTraffic: [next], expectedEtag: live.etag,
    expectedTraffic: coalesced, expectedDesiredTraffic: pinned,
  };
  expect(prepareServiceTraffic(input, live)).toMatchObject({
    preMutationTraffic: pinned, finalTraffic: [next, target(previous.revision, 0, 'preview'), target(previous.revision, 0, 'blue')],
  });
  expect(() => prepareServiceTraffic(input, { ...live, etag: 'changed' })).toThrow('Service traffic changed');
  expect(() => prepareServiceTraffic(input, { ...live, desiredTraffic: coalesced })).toThrow('Service traffic changed');
  const latest = [{ type: 'latest' as const, percent: 100 }, ...pinned.slice(1)];
  expect(prepareServiceTraffic({ ...input, expectedDesiredTraffic: undefined }, { ...live, desiredTraffic: latest }))
    .toMatchObject({ preMutationTraffic: pinned });
});

test.each([
  { operationType: 'service_traffic_update', ownership: 'managed', resourceId: randomUUID(), desiredTraffic: [next] },
  { operationType: 'service_rollback', ownership: 'external', resourceId: randomUUID(), mode: 'single_revision', revisionName: next.revision },
  { operationType: 'external_revision_rollback', externalResourceId: randomUUID(), revisionName: next.revision },
])('$operationType rejects requests without a reviewed etag', async body => {
  for (const expectedEtag of [undefined, '', '  ', 42]) {
    const response = await createOperationHandler(new Request('http://localhost/api/operations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, expectedTraffic: [previous], expectedEtag }),
    }), async () => ({} as ReturnType<typeof day2Operations>));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('expectedEtag') });
  }
});

test('recovers interrupted traffic submission, saves pinned previous traffic, and blocks revoked queued writes', async () => {
  const harness = await createHarness();
  try {
    const { pool, boss } = harness;
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const cloud = await harness.targets.register({ projectId: 'soldeck-traffic-test', displayName: 'Traffic', defaultRegion: 'europe-west1' });
    const id = randomUUID();
    await pool.query(`INSERT INTO external_resources
      (organization_id, id, cloud_target_id, resource_type, native_name, region)
      VALUES ($1, $2, $3, 'service', 'checkout', 'europe-west1')`, [organizationId, id, cloud.id]);
    const admin = day2Operations(pool, boss, { actor: 'admin', organizationId });
    const operator = day2Operations(pool, boss, { actor: 'operator', organizationId });
    const state = () => admin.getServiceTrafficControl('external', id);
    expect((await state()).control).toMatchObject({ externalWritesEnabled: false, promotionGeneration: 0 });
    // Any signed-in account may choose not to be asked: it is a setting, not a role.
    await operator.setExternalServiceWritesEnabled(id, true);
    const adapter = new FakeDay2OperationsAdapter();
    const seed = () => adapter.seedServiceTraffic(cloud.projectId, 'europe-west1', 'checkout', {
      etag: 'initial-etag', latestReadyRevision: previous.revision,
      readyRevisions: [previous.revision, next.revision, canary.revision],
      desiredTraffic: [{ type: 'latest', percent: 100 }, canary],
      effectiveTraffic: [{ type: 'latest', percent: 100 }, canary],
    });
    seed();
    const initialBaseline = [{ type: 'latest' as const, percent: 100 }, canary];
    await expect(operator.requestServiceTrafficUpdate('external', id, { desiredTraffic: [next] }))
      .rejects.toThrow('expectedTraffic');
    const revoked = await operator.requestServiceTrafficUpdate('external', id, {
      desiredTraffic: [next], expectedTraffic: initialBaseline,
    });
    await expect(operator.requestServiceRollback('external', id, {
      mode: 'single_revision', revisionName: next.revision, expectedTraffic: initialBaseline,
    })).rejects.toThrow('active traffic Operation');
    await admin.setExternalServiceWritesEnabled(id, false);
    await runOperationsWorker(pool, boss, adapter);
    await expect.poll(async () => (await admin.getOperation(revoked.id)).status, { timeout: WAIT_TIME_MS }).toBe('failed');
    // Requested while nobody had to be asked, so no answer was recorded: the worker does not guess one.
    expect((await admin.getOperation(revoked.id)).errorMessage).toBe(
      "Soldeck didn't create checkout. This changes its traffic in Google Cloud. It was not confirmed, so Soldeck did not make the change. Start it again.");
    expect((await pool.query('SELECT 1 FROM operation_provider_steps WHERE operation_id = $1', [revoked.id])).rowCount).toBe(0);
    await admin.setExternalServiceWritesEnabled(id, true);

    const drift = await operator.requestServiceTrafficUpdate('external', id, {
      desiredTraffic: [next], expectedTraffic: [previous],
    });
    await expect.poll(async () => (await admin.getOperation(drift.id)).status, { timeout: WAIT_TIME_MS }).toBe('failed');
    expect((await admin.getOperation(drift.id)).errorMessage).toContain('Service traffic changed');

    adapter.trafficLoseSubmission = true;
    const interrupted = await operator.requestServiceRollback('external', id, {
      mode: 'single_revision', revisionName: next.revision, expectedTraffic: initialBaseline, expectedEtag: 'initial-etag',
    });
    await expect.poll(async () => (await admin.getOperation(interrupted.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect((await state()).control).toMatchObject({
      autoPromotePaused: true, promotionGeneration: 1, previousTraffic: [previous, canary],
      lastVerifiedTraffic: [next, canary], lastOperationId: interrupted.id,
    });
    expect(await operator.resumeServiceAutoPromotion('external', id)).toMatchObject({
      autoPromotePaused: false, promotionGeneration: 2,
    });

    adapter.trafficLoseSubmission = false;
    adapter.trafficPollDeferrals = 1;
    const reviewedPrevious = (await state()).control.previousTraffic;
    const changedPrevious = [next, canary];
    await pool.query('UPDATE service_traffic_controls SET previous_traffic = $1 WHERE organization_id = $2',
      [JSON.stringify(changedPrevious), organizationId]);
    await expect(operator.requestServiceRollback('external', id, {
      mode: 'restore_previous', expectedTraffic: [next, canary], expectedPreviousTraffic: reviewedPrevious,
    })).rejects.toThrow('Previous traffic changed after review');
    await pool.query('UPDATE service_traffic_controls SET previous_traffic = $1 WHERE organization_id = $2',
      [JSON.stringify(reviewedPrevious), organizationId]);
    const restore = await operator.requestServiceRollback('external', id, {
      mode: 'restore_previous', expectedTraffic: [next, canary], expectedPreviousTraffic: [canary, previous],
    });
    await expect.poll(async () => (await admin.getOperation(restore.id)).reconciliation?.state, { timeout: WAIT_TIME_MS }).toBe('polling');
    await expect.poll(async () => (await admin.getOperation(restore.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect((await admin.getOperation(restore.id)).result).toMatchObject({ effectiveTraffic: [previous, canary], autoPromotePaused: true });

    // submission_unknown must stay blocking ('running'), appear in activeOperations, block competing writes,
    // and only clear once explicitly resolved via recheck or mark_failed.
    adapter.trafficLoseSubmission = true;
    adapter.trafficSkipMutation = true;
    const ambiguous = await operator.requestServiceTrafficUpdate('external', id, {
      desiredTraffic: [next], expectedTraffic: [previous, canary],
    });
    await expect.poll(async () => (await admin.getOperation(ambiguous.id)).reconciliation?.state, { timeout: WAIT_TIME_MS }).toBe('submission_unknown');
    expect((await admin.getOperation(ambiguous.id)).status).toBe('running');
    expect((await state()).activeOperations.map(operation => operation.id)).toEqual([ambiguous.id]);
    expect((await state()).control.lastOperationId).toBe(restore.id);
    await expect(operator.requestServiceTrafficUpdate('external', id, {
      desiredTraffic: [next], expectedTraffic: [previous, canary],
    })).rejects.toThrow('active traffic Operation');
    await expect(admin.resolveUnknownTrafficOperation(ambiguous.id, { mode: 'recheck' }, adapter))
      .rejects.toThrow('still does not match');
    const resolvedFailed = await operator.resolveUnknownTrafficOperation(ambiguous.id, { mode: 'mark_failed' }, adapter);
    expect(resolvedFailed.status).toBe('failed');
    expect((await state()).activeOperations).toHaveLength(0);

    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'commerce' });
    const environment = await apps.createEnvironment(app.id, { name: 'prod', cloudTargetId: cloud.id, protectionTier: 'protected' });
    const managedId = randomUUID();
    await pool.query(`INSERT INTO managed_resources (id, organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, $3, 'service', 'checkout', '{}', '{}', 'healthy')`, [managedId, organizationId, environment.id]);

    // External alias of a protected managed service must NOT bypass protected-env admin confirmation,
    // resume auth, or submission_unknown recovery confirmation, and must expose protectedEnvironmentName.
    expect((await state()).protectedEnvironmentName).toBe('prod');
    const managedState = await admin.getServiceTrafficControl('managed', managedId);
    expect(managedState.recentOperations.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: ambiguous.id, status: 'failed' },
      { id: restore.id, status: 'succeeded' },
      { id: interrupted.id, status: 'succeeded' },
      { id: drift.id, status: 'failed' },
      { id: revoked.id, status: 'failed' },
    ]);
    const externalProtected = await operator.requestServiceTrafficUpdate('external', id, {
      desiredTraffic: [next], expectedTraffic: [previous, canary],
    });
    expect(externalProtected.status).toBe('awaiting_confirmation');
    adapter.trafficLoseSubmission = true;
    adapter.trafficSkipMutation = true;
    await admin.confirmOperation(externalProtected.id, 'prod');
    await expect.poll(async () => (await admin.getOperation(externalProtected.id)).reconciliation?.state, { timeout: WAIT_TIME_MS }).toBe('submission_unknown');
    // Recovery enforces resource scope and the exact environment name for mark_failed; explicit recheck settles succeeded once live matches.
    await expect(admin.resolveUnknownTrafficOperation(externalProtected.id, {
      mode: 'mark_failed', confirmationText: 'prod', ownership: 'managed', resourceId: managedId,
    }, adapter)).rejects.toThrow('not found');
    await expect(admin.resolveUnknownTrafficOperation(externalProtected.id, {
      mode: 'mark_failed', confirmationText: 'wrong',
    }, adapter)).rejects.toThrow('exact Environment name');
    adapter.seedServiceTraffic(cloud.projectId, 'europe-west1', 'checkout', {
      etag: 'after-external-recheck', latestReadyRevision: next.revision,
      readyRevisions: [previous.revision, next.revision, canary.revision],
      desiredTraffic: [next, canary], effectiveTraffic: [next, canary],
    });
    const rechecked = await admin.resolveUnknownTrafficOperation(externalProtected.id, {
      mode: 'recheck', ownership: 'external', resourceId: id,
    }, adapter);
    expect(rechecked.status).toBe('succeeded');
    expect(rechecked.result).toMatchObject({ effectiveTraffic: [next, canary] });
    adapter.trafficLoseSubmission = false;
    adapter.trafficSkipMutation = false;
    adapter.trafficPollDeferrals = 0;

    const protectedOperation = await operator.requestServiceTrafficUpdate('managed', managedId, {
      desiredTraffic: [previous], expectedTraffic: [next, canary],
    });
    expect(protectedOperation.status).toBe('awaiting_confirmation');
    expect(protectedOperation.previewSummary).toContain('A rollback does not undo database migrations.');
    expect(await hasActiveServiceTrafficOperation(pool, organizationId, environment.id)).toBe(true);
    expect((await state()).activeOperations.map(operation => operation.id)).toEqual([protectedOperation.id]);
    await expect(admin.confirmOperation(protectedOperation.id, 'wrong')).rejects.toThrow('exact Environment name');
    await operator.confirmOperation(protectedOperation.id, 'prod');
    await expect.poll(async () => (await admin.getOperation(protectedOperation.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect(await hasActiveServiceTrafficOperation(pool, organizationId, environment.id)).toBe(false);

    const deploymentId = randomUUID();
    const baseline = [target(previous.revision, 75, 'prod'), target(next.revision, 25)];
    await pool.query(
      `INSERT INTO deployments (organization_id, environment_id, managed_resource_id, id, source_config,
        commit_sha, actor, status, service_rollout)
       VALUES ($1, $2, $3, $4, '{}', '', 'operator', 'succeeded', $5)`,
      [organizationId, environment.id, managedId, deploymentId, { baseline }],
    );
    // The deployment history: an older deploy made the previous revision, the newest one (active) the next.
    const olderDeploy = randomUUID();
    const newerDeploy = randomUUID();
    await pool.query(
      `INSERT INTO deployments (organization_id, environment_id, managed_resource_id, id, source_config,
        commit_sha, actor, status, revision_name, active, created_at)
       VALUES ($1, $2, $3, $4, '{}', '', 'operator', 'succeeded', $5, false, clock_timestamp() - interval '2 hours'),
              ($1, $2, $3, $6, '{}', '', 'operator', 'succeeded', $7, true, clock_timestamp() - interval '1 hour')`,
      [organizationId, environment.id, managedId, olderDeploy, previous.revision, newerDeploy, next.revision],
    );
    const restoreBaseline = await operator.requestServiceRollback('managed', managedId, {
      mode: 'restore_deployment_baseline', deploymentId, expectedTraffic: [previous, canary],
    });
    expect(restoreBaseline.status).toBe('awaiting_confirmation');
    await admin.confirmOperation(restoreBaseline.id, 'prod');
    await expect.poll(async () => (await admin.getOperation(restoreBaseline.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect((await admin.getOperation(restoreBaseline.id)).result).toMatchObject({
      effectiveTraffic: baseline, autoPromotePaused: true,
    });
    // After the rollback the older deploy serves the most (75%): it is the active one now, not the newer one.
    const { rows: activeRows } = await pool.query(`SELECT id FROM deployments WHERE organization_id = $1 AND managed_resource_id = $2 AND active`,
      [organizationId, managedId]);
    expect(activeRows.map(row => row.id)).toEqual([olderDeploy]);
    const aliasEnvironment = await apps.createEnvironment(app.id, {
      name: 'standard-alias', cloudTargetId: cloud.id, protectionTier: 'standard',
    });
    const managedAlias = randomUUID();
    await pool.query(`INSERT INTO managed_resources (id, organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, $3, 'service', 'checkout', '{}', '{}', 'healthy')`, [managedAlias, organizationId, aliasEnvironment.id]);
    const aliasRollback = await operator.requestServiceRollback('managed', managedAlias, {
      mode: 'single_revision', revisionName: next.revision, expectedTraffic: baseline,
    });
    expect(aliasRollback).toMatchObject({
      status: 'awaiting_confirmation',
      environmentId: aliasEnvironment.id,
      parameters: { confirmationEnvironmentName: 'prod' },
    });
    await expect(admin.confirmOperation(aliasRollback.id, 'standard-alias')).rejects.toThrow('exact Environment name "prod"');
    expect((await admin.confirmOperation(aliasRollback.id, 'prod')).status).toBe('queued');
    await expect.poll(async () => (await admin.getOperation(aliasRollback.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');

    const live = await adapter.readServiceTrafficState(cloud.projectId, 'europe-west1', 'checkout');
    const pending = await operator.requestServiceTrafficUpdate('external', id, {
      desiredTraffic: [previous], expectedTraffic: live.effectiveTraffic, expectedEtag: live.etag,
    });
    expect(pending.previewSummary).toContain('Current traffic');
    expect(pending.previewSummary).toContain(`Proposed traffic is ${previous.revision} (100%), ${previous.revision} (0%, tag prod)`);
    await admin.setExternalServiceWritesEnabled(id, false);
    await harness.targets.disconnect(cloud.id, { confirmProjectId: cloud.projectId });
    const attempts = await Promise.allSettled([
      admin.cancelPendingTrafficOperation('managed', managedId, pending.id),
      admin.cancelPendingTrafficOperation('external', id, pending.id),
    ]);
    expect(attempts.filter(attempt => attempt.status === 'fulfilled')).toEqual([
      { status: 'fulfilled', value: expect.objectContaining({ status: 'failed', result: { cancelled: true } }) },
    ]);
    await expect(admin.confirmOperation(pending.id, 'prod')).rejects.toThrow('no longer awaiting confirmation');
    expect((await state()).activeOperations).toHaveLength(0);
    expect((await pool.query('SELECT 1 FROM operation_provider_steps WHERE operation_id = $1', [pending.id])).rowCount).toBe(0);
    const { rows: audit } = await pool.query(`SELECT action, actor, outcome, details FROM audit_log
      WHERE details->>'operationId' = $1 AND action IN ('operation_requested', 'operation_cancelled') ORDER BY id`, [pending.id]);
    expect(audit).toEqual([
      expect.objectContaining({ action: 'operation_requested', details: expect.objectContaining({
        beforeTraffic: live.effectiveTraffic, afterTraffic: [previous, target(previous.revision, 0, 'prod')],
      }) }),
      expect.objectContaining({ action: 'operation_cancelled', actor: 'admin', outcome: 'cancelled' }),
    ]);
  } finally {
    await harness.close();
  }
});

test('a traffic change on a service Soldeck did not create asks first; the accepted answer is recorded and the worker honours it', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const projectId = 'soldeck-traffic-ask';
    const region = 'europe-west1';
    const cloud = await targets.register({ projectId, displayName: 'Traffic', defaultRegion: region });
    const id = randomUUID();
    await pool.query(`INSERT INTO external_resources
      (organization_id, id, cloud_target_id, resource_type, native_name, region)
      VALUES ($1, $2, $3, 'service', 'checkout', $4)`, [organizationId, id, cloud.id, region]);
    const actor = { actor: 'someone@example.test', organizationId };
    const bare = day2Operations(pool, boss, actor);
    const confirmed = day2Operations(pool, boss, actor, undefined, new Set(['not_created_by_soldeck']));
    const adapter = new FakeDay2OperationsAdapter();
    adapter.seedServiceTraffic(projectId, region, 'checkout', {
      etag: 'initial', readyRevisions: [previous.revision, next.revision], desiredTraffic: [previous], effectiveTraffic: [previous],
    });
    const recorded = async (operationId: string) => (await pool.query<{ confirmed_overrides: string[] }>(
      'SELECT confirmed_overrides FROM operations WHERE id = $1', [operationId])).rows[0].confirmed_overrides;
    const warning = { code: 'not_created_by_soldeck', message: "Soldeck didn't create checkout. This changes its traffic in Google Cloud." };

    // The switch is off by default: a bare request is asked, for a split and for a rollback alike. Nothing is queued.
    expect((await bare.getServiceTrafficControl('external', id)).control.externalWritesEnabled).toBe(false);
    await expect(bare.requestServiceTrafficUpdate('external', id, { desiredTraffic: [next], expectedTraffic: [previous] }))
      .rejects.toMatchObject({ status: 409, code: 'confirmation_required', warnings: [warning] });
    await expect(bare.requestServiceRollback('external', id, { mode: 'single_revision', revisionName: next.revision, expectedTraffic: [previous] }))
      .rejects.toMatchObject({ status: 409, code: 'confirmation_required', warnings: [warning] });
    expect((await pool.query('SELECT 1 FROM operations WHERE resource_id = $1', [id])).rowCount).toBe(0);

    // Confirmed: it goes ahead, the answer stays with the Operation and in Activity, and the worker honours it.
    const operation = await confirmed.requestServiceTrafficUpdate('external', id, { desiredTraffic: [next], expectedTraffic: [previous] });
    expect(operation.status).toBe('queued');
    expect(await recorded(operation.id)).toEqual(['not_created_by_soldeck']);
    const { rows: [requested] } = await pool.query(`SELECT details FROM audit_log
      WHERE action = 'operation_requested' AND details->>'operationId' = $1`, [operation.id]);
    expect(requested.details).toMatchObject({ acceptedOverrides: ['not_created_by_soldeck'] });
    await runOperationsWorker(pool, boss, adapter);
    await expect.poll(async () => (await bare.getOperation(operation.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect((await adapter.readServiceTrafficState(projectId, region, 'checkout')).effectiveTraffic).toEqual([next]);

    // "Change without asking" for this service: no question, and nothing to record.
    await bare.setExternalServiceWritesEnabled(id, true);
    const quiet = await bare.requestServiceTrafficUpdate('external', id, { desiredTraffic: [previous], expectedTraffic: [next] });
    expect(await recorded(quiet.id)).toEqual([]);
    await expect.poll(async () => (await bare.getOperation(quiet.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
  } finally {
    await close();
  }
});

test('a protected traffic change on a service Soldeck did not create keeps its answer through the typed confirmation', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const projectId = 'soldeck-traffic-ask-protected';
    const region = 'europe-west1';
    const cloud = await targets.register({ projectId, displayName: 'Traffic', defaultRegion: region });
    const [applicationId, environmentId, externalId] = [randomUUID(), randomUUID(), randomUUID()];
    await pool.query('INSERT INTO applications (organization_id, id, name) VALUES ($1, $2, $3)', [organizationId, applicationId, 'Ask']);
    await pool.query(`INSERT INTO environments (organization_id, id, application_id, cloud_target_id, name, protection_tier)
      VALUES ($1, $2, $3, $4, 'prod', 'protected')`, [organizationId, environmentId, applicationId, cloud.id]);
    // The same Cloud Run service is also listed in a protected environment, so the change waits for the typed name.
    await pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, compute_driver, spec, status)
      VALUES ($1, $2, 'service', 'checkout', 'cloud_run', '{}', 'healthy')`, [organizationId, environmentId]);
    await pool.query(`INSERT INTO external_resources (organization_id, id, cloud_target_id, resource_type, native_name, region)
      VALUES ($1, $2, $3, 'service', 'checkout', $4)`, [organizationId, externalId, cloud.id, region]);
    const actor = { actor: 'someone@example.test', organizationId };
    const bare = day2Operations(pool, boss, actor);
    const confirmed = day2Operations(pool, boss, actor, undefined, new Set(['not_created_by_soldeck']));
    const adapter = new FakeDay2OperationsAdapter();
    adapter.seedServiceTraffic(projectId, region, 'checkout', {
      etag: 'initial', readyRevisions: [previous.revision, next.revision], desiredTraffic: [previous], effectiveTraffic: [previous],
    });
    const recorded = async (operationId: string) => (await pool.query<{ confirmed_overrides: string[] }>(
      'SELECT confirmed_overrides FROM operations WHERE id = $1', [operationId])).rows[0].confirmed_overrides;

    const pending = await confirmed.requestServiceTrafficUpdate('external', externalId, { desiredTraffic: [next], expectedTraffic: [previous] });
    expect(pending.status).toBe('awaiting_confirmation');
    // The typed confirmation does not ask again: the answer was recorded with the request.
    expect((await bare.confirmOperation(pending.id, 'prod')).status).toBe('queued');
    await runOperationsWorker(pool, boss, adapter);
    await expect.poll(async () => (await bare.getOperation(pending.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');

    // Requested while the user had chosen not to be asked, then that choice was taken back: the
    // typed confirmation asks, and records the answer for the worker.
    await bare.setExternalServiceWritesEnabled(externalId, true);
    const later = await bare.requestServiceTrafficUpdate('external', externalId, { desiredTraffic: [previous], expectedTraffic: [next] });
    await bare.setExternalServiceWritesEnabled(externalId, false);
    await expect(bare.confirmOperation(later.id, 'prod')).rejects.toMatchObject({
      status: 409, code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'not_created_by_soldeck' })],
    });
    expect((await confirmed.confirmOperation(later.id, 'prod')).status).toBe('queued');
    expect(await recorded(later.id)).toEqual(['not_created_by_soldeck']);
    await expect.poll(async () => (await bare.getOperation(later.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
  } finally {
    await close();
  }
});

test('backs off unreadable Cloud Run handles and rechecks the recorded submission without another PATCH', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const projectId = 'soldeck-traffic-unreadable';
    const region = 'europe-west1';
    const cloud = await targets.register({ projectId, displayName: 'Traffic', defaultRegion: region });
    const id = randomUUID();
    await pool.query(`INSERT INTO external_resources
      (organization_id, id, cloud_target_id, resource_type, native_name, region)
      VALUES ($1, $2, $3, 'service', 'checkout', $4)`, [organizationId, id, cloud.id, region]);
    const admin = day2Operations(pool, boss, { actor: 'admin', organizationId });
    await admin.setExternalServiceWritesEnabled(id, true);
    const adapter = new FakeDay2OperationsAdapter();
    adapter.seedServiceTraffic(projectId, region, 'checkout', {
      etag: 'initial', readyRevisions: [previous.revision, next.revision], desiredTraffic: [previous], effectiveTraffic: [previous],
    });
    const mutate = vi.spyOn(adapter, 'seedServiceTraffic');
    const poll = vi.spyOn(adapter, 'pollCloudRunOperation').mockRejectedValue(new Error('provider unavailable'));
    poll.mockResolvedValueOnce({ done: false });
    await runOperationsWorker(pool, boss, adapter);
    const operation = await admin.requestServiceTrafficUpdate('external', id, {
      desiredTraffic: [next], expectedTraffic: [previous], expectedEtag: 'initial',
    });
    const read = () => admin.getOperation(operation.id);
    const expedite = async () => {
      await pool.query('UPDATE operations SET reconcile_after = clock_timestamp() WHERE id = $1', [operation.id]);
      await pool.query(`UPDATE pgboss.job SET start_after = clock_timestamp() WHERE name = $1
        AND state = 'created' AND data->>'operationId' = $2`, [DAY2_OPERATION_QUEUE, operation.id]);
    };
    await expect.poll(async () => (await read()).reconciliation?.state, { timeout: WAIT_TIME_MS }).toBe('polling');
    expect((await read()).reconciliation?.trafficReadFailures).toBeUndefined();
    await expedite();
    for (const [index, delay] of [5, 10, 20, 40].entries()) {
      await expect.poll(async () => (await read()).reconciliation?.trafficReadFailures, { timeout: WAIT_TIME_MS }).toBe(index + 1);
      const nextAttemptAt = (await read()).reconciliation?.nextAttemptAt;
      expect(Date.parse(nextAttemptAt!) - Date.now()).toBeGreaterThan((delay - 3) * 1000);
      await expedite();
    }
    const handle = { projectId, operationName: operation.id };
    await expect.poll(async () => (await read()).reconciliation?.state, { timeout: WAIT_TIME_MS }).toBe('submission_unknown');
    expect((await read()).reconciliation).toMatchObject({ providerOperation: handle, nextAttemptAt: null });
    await expect(admin.resolveUnknownTrafficOperation(operation.id, { mode: 'mark_failed' }, adapter))
      .rejects.toThrow('terminal failure');
    expect(mutate).toHaveBeenCalledTimes(1);
    const live = await adapter.readServiceTrafficState(projectId, region, 'checkout');
    adapter.seedServiceTraffic(projectId, region, 'checkout', { ...live, reconciling: true });
    await expect(admin.resolveUnknownTrafficOperation(operation.id, { mode: 'recheck' }, adapter))
      .rejects.toThrow('settled, pinned configuration');
    adapter.seedServiceTraffic(projectId, region, 'checkout', {
      ...live, latestReadyRevision: next.revision, desiredTraffic: [{ type: 'latest', percent: 100 }],
    });
    await expect(admin.resolveUnknownTrafficOperation(operation.id, { mode: 'recheck' }, adapter))
      .rejects.toThrow('settled, pinned configuration');
    adapter.seedServiceTraffic(projectId, region, 'checkout', live);
    expect((await admin.resolveUnknownTrafficOperation(operation.id, { mode: 'recheck' }, adapter)).status).toBe('succeeded');
    const { rows: steps } = await pool.query(`SELECT state, provider_operation_name FROM operation_provider_steps WHERE operation_id = $1`, [operation.id]);
    expect(steps).toEqual([{ state: 'succeeded', provider_operation_name: handle.operationName }]);
  } finally {
    await close();
  }
});

test('lets any signed-in account release a repeatedly missing handle after proving its original traffic never changed', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const projectId = 'soldeck-traffic-missing';
    const region = 'europe-west1';
    const cloud = await targets.register({ projectId, displayName: 'Traffic', defaultRegion: region });
    const id = randomUUID();
    await pool.query(`INSERT INTO external_resources
      (organization_id, id, cloud_target_id, resource_type, native_name, region)
      VALUES ($1, $2, $3, 'service', 'checkout', $4)`, [organizationId, id, cloud.id, region]);
    const admin = day2Operations(pool, boss, { actor: 'admin', organizationId });
    await admin.setExternalServiceWritesEnabled(id, true);
    const adapter = new FakeDay2OperationsAdapter();
    const baseline = {
      etag: 'before', reconciling: false, readyRevisions: [previous.revision, next.revision],
      desiredTraffic: [previous], effectiveTraffic: [previous],
    };
    const seed = (snapshot: typeof baseline) => adapter.seedServiceTraffic(projectId, region, 'checkout', snapshot);
    seed(baseline);
    adapter.trafficSkipMutation = true;
    const poll = vi.spyOn(adapter, 'pollCloudRunOperation')
      .mockRejectedValue(new CloudRunOperationNotFoundError('Operation missing'));
    await runOperationsWorker(pool, boss, adapter);
    const operation = await admin.requestServiceTrafficUpdate('external', id, {
      desiredTraffic: [next], expectedTraffic: [previous], expectedEtag: baseline.etag,
    });
    const expedite = async () => {
      await pool.query('UPDATE operations SET reconcile_after = clock_timestamp() WHERE id = $1', [operation.id]);
      await pool.query(`UPDATE pgboss.job SET start_after = clock_timestamp() WHERE name = $1
        AND state = 'created' AND data->>'operationId' = $2`, [DAY2_OPERATION_QUEUE, operation.id]);
    };
    const waitForMissing = async () => {
      for (const count of [1, 2, 3, 4, 5]) {
        await expect.poll(async () => (await admin.getOperation(operation.id)).reconciliation?.trafficHandleNotFoundCount,
          { timeout: WAIT_TIME_MS }).toBe(count);
        if (count < 5) await expedite();
      }
    };
    await waitForMissing();
    const resolve = (confirmationText = 'checkout') => admin.resolveUnknownTrafficOperation(operation.id,
      { mode: 'release_missing_handle', confirmationText }, adapter);
    await expect(resolve('wrong name')).rejects.toThrow('Enter "checkout"');
    poll.mockResolvedValueOnce({ done: false });
    expect(await resolve()).toMatchObject({ status: 'running', reconciliation: { state: 'polling' } });
    await expedite();
    await waitForMissing();
    poll.mockRejectedValueOnce(new Error('Credential expired'));
    await expect(resolve()).rejects.toThrow('must repeatedly report');
    seed({ ...baseline, reconciling: true });
    await expect(resolve()).rejects.toThrow('unchanged, settled traffic baseline');
    seed({ ...baseline, etag: 'different' });
    await expect(resolve()).rejects.toThrow('unchanged, settled traffic baseline');
    seed({ ...baseline, effectiveTraffic: [next] });
    await expect(resolve()).rejects.toThrow('unchanged, settled traffic baseline');
    seed(baseline);
    expect(await resolve()).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining('operation missing') });
    expect((await admin.getServiceTrafficControl('external', id)).control).toMatchObject({
      autoPromotePaused: true, promotionGeneration: 1,
    });
    const { rows: steps } = await pool.query(`SELECT state, provider_operation_name FROM operation_provider_steps WHERE operation_id = $1`, [operation.id]);
    expect(steps).toEqual([{ state: 'failed', provider_operation_name: operation.id }]);
    const { rows: [audit] } = await pool.query(`SELECT details FROM audit_log
      WHERE details->>'operationId' = $1 AND action = 'operation_failed'`, [operation.id]);
    expect(audit.details).toMatchObject({
      providerOperation: { projectId, operationName: operation.id }, releasedMissingHandle: true,
      evidence: { etag: baseline.etag, effectiveTraffic: [previous], consecutiveNotFoundCount: 5 },
    });
  } finally {
    await close();
  }
});


test('Cloud Run traffic submission uses a pinned revision and the live etag', async () => {
  const projectId = 'soldeck-traffic-gcp';
  const region = 'europe-west1';
  const operationName = `projects/${projectId}/locations/${region}/operations/traffic-1`;
  const revisionType = 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION';
  let patched = false;
  const provider = new GcpUserTokenProvider({
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith(operationName)) return Response.json({ done: true });
      if (url.endsWith('/revisions?pageSize=100')) return Response.json({ revisions: [] });
      if (url.endsWith(`/revisions/${next.revision}`)) {
        return Response.json({ conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }] });
      }
      if (url.endsWith('/services/checkout?updateMask=traffic')) {
        expect(init?.method).toBe('PATCH');
        expect(JSON.parse(String(init?.body))).toEqual({
          etag: 'live-etag',
          traffic: [{ ...next, type: revisionType }],
        });
        patched = true;
        return Response.json({ name: operationName });
      }
      if (url.endsWith('/services/checkout')) {
        const traffic = [{ ...(patched ? next : previous), type: revisionType }];
        return Response.json({ etag: 'live-etag', traffic, trafficStatuses: traffic });
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });
  vi.spyOn(provider, 'getAccessToken').mockResolvedValue('test-token');
  const adapter = new GcpDay2OperationsAdapter({}, provider);
  const result = await adapter.updateServiceTraffic({
    operationId: 'traffic-1', organizationId: DEFAULT_ORGANIZATION_ID, resourceId: 'resource-1',
    ownership: 'managed', operationType: 'service_traffic_update', nativeName: 'checkout', projectId, region,
    desiredTraffic: [next], expectedTraffic: [previous], expectedEtag: 'live-etag',
  }, {
    async runCloudRunTrafficStep(_key, step) {
      const prepared = await step.prepare();
      const handle = await step.submit(prepared);
      expect(handle).toEqual({ projectId, operationName });
      expect(await adapter.pollCloudRunOperation(handle)).toMatchObject({ done: true });
      return { previousTraffic: prepared.preMutationTraffic, snapshot: await step.verifySettled(prepared) };
    },
  });
  expect(result.previousTraffic).toEqual([previous]);
  expect(result.effectiveTraffic).toEqual([next]);
});
