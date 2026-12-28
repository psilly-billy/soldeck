import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AGENT_PROPOSAL_HOURLY_LIMIT,
  AGENT_PROPOSAL_MAX_NOTE_LENGTH,
  AGENT_PROPOSAL_WAITING_LIMIT,
  AgentProposalEnvironmentNotFoundError,
  AgentProposalRateLimitError,
  AgentProposalWaitingLimitError,
  applications,
  createAgentProposal,
  DEFAULT_ORGANIZATION_ID,
  dismissAgentProposal,
  dismissWaitingAgentProposalsForKey,
  getAgentProposal,
  getAgentProposalForKey,
  InvalidAgentProposalError,
  listWaitingAgentProposals,
  listWaitingProjectAgentProposals,
  markAgentProposalUsed,
  withdrawAgentProposal,
} from '../packages/db/src/index';
import { createHarness } from './harness';

interface SeededEnvironment {
  cloudTargetId: string;
  environmentId: string;
}

async function seedProjectWithEnvironments(
  harness: Awaited<ReturnType<typeof createHarness>>,
  projectId: string,
  envNames: string[],
): Promise<{ cloudTargetId: string; environments: Record<string, SeededEnvironment> }> {
  const { rows: [target] } = await harness.pool.query<{ id: string }>(
    `INSERT INTO cloud_targets (organization_id, project_id, display_name, default_region, status)
     VALUES ($1, $2, $3, 'europe-west1', 'healthy') RETURNING id::text`,
    [DEFAULT_ORGANIZATION_ID, projectId, `Project ${projectId}`],
  );
  const store = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
  const environments: Record<string, SeededEnvironment> = {};
  for (const name of envNames) {
    const env = await store.createProjectEnvironment(target!.id, { name, protectionTier: 'standard' });
    environments[name] = { cloudTargetId: target!.id, environmentId: env.id };
  }
  return { cloudTargetId: target!.id, environments };
}

async function seedChange(pool: Pool, environmentId: string, serviceName: string): Promise<string> {
  const { rows: [resource] } = await pool.query<{ id: string }>(
    `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, compute_driver, spec, status)
     VALUES ($1, $2, 'service', $3, 'cloud_run', '{}'::jsonb, 'healthy') RETURNING id::text`,
    [DEFAULT_ORGANIZATION_ID, environmentId, serviceName],
  );
  const { rows: [change] } = await pool.query<{ id: string }>(
    `INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status)
     VALUES ($1, $2, $3, 'plan_apply', 'awaiting_confirmation') RETURNING id::text`,
    [DEFAULT_ORGANIZATION_ID, environmentId, resource!.id],
  );
  return change!.id;
}

describe('agent proposals store', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let projectA: { cloudTargetId: string; environments: Record<string, SeededEnvironment> };
  let projectB: { cloudTargetId: string; environments: Record<string, SeededEnvironment> };

  beforeAll(async () => {
    harness = await createHarness();
    // Concurrency tests launch up to 12 transactions at once.
    harness.pool.options.max = 16;
    projectA = await seedProjectWithEnvironments(harness, 'agent-prop-a', ['dev', 'staging']);
    projectB = await seedProjectWithEnvironments(harness, 'agent-prop-b', ['dev']);
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('creates, reads, lists, withdraws, dismisses, and marks proposals used without validating settings', async () => {
    const dev = projectA.environments.dev!;
    const staging = projectA.environments.staging!;
    const key1 = `key-${randomUUID()}`;
    const key2 = `key-${randomUUID()}`;

    // Arbitrary settings object is stored verbatim without service-schema validation.
    const rawSettings = {
      name: 'billing-api',
      cpuPreset: 'not-a-valid-preset',
      unknownField: { nested: [1, true, null] },
      port: -999,
    };
    const exactMaxNote = '🚀'.repeat(AGENT_PROPOSAL_MAX_NOTE_LENGTH);
    const created = await createAgentProposal(harness.pool, {
      agentKeyId: key1,
      agentName: 'Claude Code',
      cloudTargetId: dev.cloudTargetId,
      environmentId: dev.environmentId,
      serviceName: 'billing-api',
      settings: rawSettings,
      note: exactMaxNote,
    });

    expect(created).toMatchObject({
      organizationId: DEFAULT_ORGANIZATION_ID,
      agentKeyId: key1,
      agentName: 'Claude Code',
      cloudTargetId: dev.cloudTargetId,
      environmentId: dev.environmentId,
      serviceName: 'billing-api',
      settings: rawSettings,
      note: exactMaxNote,
      status: 'waiting',
      decidedAt: null,
      changeId: null,
    });
    expect(Date.parse(created.createdAt)).not.toBeNaN();

    // Omitted or null note defaults to empty string; note over 500 characters is refused.
    const emptyNote = await createAgentProposal(harness.pool, {
      agentKeyId: key2,
      agentName: 'Other Agent',
      cloudTargetId: dev.cloudTargetId,
      environmentId: dev.environmentId,
      serviceName: 'billing-api',
      settings: { port: 8080 },
      note: null,
    });
    expect(emptyNote.note).toBe('');

    await expect(createAgentProposal(harness.pool, {
      agentKeyId: key1,
      agentName: 'Claude Code',
      cloudTargetId: dev.cloudTargetId,
      environmentId: dev.environmentId,
      serviceName: 'too-long-note',
      settings: {},
      note: 'a'.repeat(AGENT_PROPOSAL_MAX_NOTE_LENGTH + 1),
    })).rejects.toBeInstanceOf(InvalidAgentProposalError);

    // Mismatched project/environment pair is refused.
    await expect(createAgentProposal(harness.pool, {
      agentKeyId: key1,
      agentName: 'Claude Code',
      cloudTargetId: projectB.cloudTargetId,
      environmentId: dev.environmentId,
      serviceName: 'wrong-project',
      settings: {},
    })).rejects.toBeInstanceOf(AgentProposalEnvironmentNotFoundError);

    // getAgentProposal and getAgentProposalForKey respect key ownership.
    expect(await getAgentProposal(harness.pool, { id: created.id })).toEqual(created);
    expect(await getAgentProposal(harness.pool, { id: 'not-a-uuid' })).toBeNull();
    expect(await getAgentProposalForKey(harness.pool, { id: created.id, agentKeyId: key1 })).toEqual(created);
    expect(await getAgentProposalForKey(harness.pool, { id: created.id, agentKeyId: key2 })).toBeNull();

    // listWaitingAgentProposals scopes to the requested environment, newest first.
    const stagingProposal = await createAgentProposal(harness.pool, {
      agentKeyId: key1,
      agentName: 'Claude Code',
      cloudTargetId: staging.cloudTargetId,
      environmentId: staging.environmentId,
      serviceName: 'worker',
      settings: { port: 8080 },
    });
    const waitingDev = await listWaitingAgentProposals(harness.pool, { environmentId: dev.environmentId });
    expect(waitingDev.map(item => item.id)).toEqual([emptyNote.id, created.id]);

    // withdrawAgentProposal: refuses another key, succeeds for own key, then refuses a second time.
    expect(await withdrawAgentProposal(harness.pool, { id: created.id, agentKeyId: key2 })).toBeNull();
    const withdrawn = await withdrawAgentProposal(harness.pool, { id: created.id, agentKeyId: key1 });
    expect(withdrawn).toMatchObject({ id: created.id, status: 'withdrawn', changeId: null });
    expect(withdrawn?.decidedAt).not.toBeNull();
    expect(await withdrawAgentProposal(harness.pool, { id: created.id, agentKeyId: key1 })).toBeNull();
    expect(await dismissAgentProposal(harness.pool, { id: created.id })).toBeNull();
    expect(await getAgentProposal(harness.pool, { id: created.id })).toEqual(withdrawn);
    expect(await getAgentProposalForKey(harness.pool, { id: created.id, agentKeyId: key1 })).toEqual(withdrawn);

    // dismissAgentProposal: only waiting proposals transition.
    const dismissed = await dismissAgentProposal(harness.pool, { id: emptyNote.id });
    expect(dismissed).toMatchObject({ id: emptyNote.id, status: 'dismissed', changeId: null });
    expect(dismissed?.decidedAt).not.toBeNull();
    expect(await dismissAgentProposal(harness.pool, { id: emptyNote.id })).toBeNull();

    // markAgentProposalUsed: links to a structural change in the same environment, only once.
    const otherEnvChangeId = await seedChange(harness.pool, dev.environmentId, `svc-dev-${randomUUID().slice(0, 6)}`);
    await expect(markAgentProposalUsed(harness.pool, { id: stagingProposal.id, changeId: otherEnvChangeId }))
      .rejects.toBeInstanceOf(InvalidAgentProposalError);

    const changeId = await seedChange(harness.pool, staging.environmentId, `svc-stg-${randomUUID().slice(0, 6)}`);
    const used = await markAgentProposalUsed(harness.pool, { id: stagingProposal.id, changeId });
    expect(used).toMatchObject({ id: stagingProposal.id, status: 'used', changeId });
    expect(used?.decidedAt).not.toBeNull();
    expect(await markAgentProposalUsed(harness.pool, { id: stagingProposal.id, changeId })).toBeNull();
    expect(await withdrawAgentProposal(harness.pool, { id: stagingProposal.id, agentKeyId: key1 })).toBeNull();
    expect(await listWaitingAgentProposals(harness.pool, { environmentId: staging.environmentId })).toEqual([]);
  });

  it('replaces older waiting proposals for the same key+environment+service and enforces 5 waiting and 20/hour limits', async () => {
    const dev = projectA.environments.dev!;
    const staging = projectA.environments.staging!;
    const key = `key-limits-${randomUUID()}`;
    const otherKey = `key-other-${randomUUID()}`;

    // Fill 5 waiting proposals for 5 distinct services under `key`.
    const firstBatch = [];
    for (let index = 0; index < AGENT_PROPOSAL_WAITING_LIMIT; index++) {
      firstBatch.push(await createAgentProposal(harness.pool, {
        agentKeyId: key,
        agentName: 'Limit Agent',
        cloudTargetId: dev.cloudTargetId,
        environmentId: dev.environmentId,
        serviceName: `svc-${index}`,
        settings: { step: index },
      }));
    }

    // A 6th distinct service is refused with AgentProposalWaitingLimitError.
    await expect(createAgentProposal(harness.pool, {
      agentKeyId: key,
      agentName: 'Limit Agent',
      cloudTargetId: dev.cloudTargetId,
      environmentId: dev.environmentId,
      serviceName: 'svc-sixth',
      settings: {},
    })).rejects.toBeInstanceOf(AgentProposalWaitingLimitError);

    // Same service name in a different environment counts as distinct (still refused at 5 waiting).
    await expect(createAgentProposal(harness.pool, {
      agentKeyId: key,
      agentName: 'Limit Agent',
      cloudTargetId: staging.cloudTargetId,
      environmentId: staging.environmentId,
      serviceName: 'svc-0',
      settings: {},
    })).rejects.toBeInstanceOf(AgentProposalWaitingLimitError);

    // Replacing an existing waiting proposal for the same key+environment+service succeeds even at 5 waiting.
    const replacement = await createAgentProposal(harness.pool, {
      agentKeyId: key,
      agentName: 'Limit Agent',
      cloudTargetId: dev.cloudTargetId,
      environmentId: dev.environmentId,
      serviceName: 'svc-0',
      settings: { step: 'replaced' },
    });
    expect(replacement.status).toBe('waiting');
    const replacedOld = await getAgentProposal(harness.pool, { id: firstBatch[0]!.id });
    expect(replacedOld?.status).toBe('replaced');
    expect(replacedOld?.decidedAt).not.toBeNull();

    // Another key is unaffected by `key`'s waiting limit and does not replace `key`'s waiting proposal.
    const otherKeysProposal = await createAgentProposal(harness.pool, {
      agentKeyId: otherKey,
      agentName: 'Second Agent',
      cloudTargetId: dev.cloudTargetId,
      environmentId: dev.environmentId,
      serviceName: 'svc-0',
      settings: { owner: 'other' },
    });
    expect((await getAgentProposal(harness.pool, { id: replacement.id }))?.status).toBe('waiting');
    expect(otherKeysProposal.status).toBe('waiting');

    // Bring `key` up to the 20/hour creation limit (we already created 6 proposals under `key`).
    let latest = replacement;
    for (let createdCount = 6; createdCount < AGENT_PROPOSAL_HOURLY_LIMIT; createdCount++) {
      latest = await createAgentProposal(harness.pool, {
        agentKeyId: key,
        agentName: 'Limit Agent',
        cloudTargetId: dev.cloudTargetId,
        environmentId: dev.environmentId,
        serviceName: 'svc-0',
        settings: { step: createdCount },
      });
    }

    // The 21st proposal within the hour fails with AgentProposalRateLimitError and leaves the current waiting proposal intact.
    await expect(createAgentProposal(harness.pool, {
      agentKeyId: key,
      agentName: 'Limit Agent',
      cloudTargetId: dev.cloudTargetId,
      environmentId: dev.environmentId,
      serviceName: 'svc-0',
      settings: { step: 'over-limit' },
    })).rejects.toBeInstanceOf(AgentProposalRateLimitError);
    expect((await getAgentProposal(harness.pool, { id: latest.id }))?.status).toBe('waiting');

    // Once one of the 20 rows ages past an hour, creating another succeeds.
    await harness.pool.query(
      `UPDATE agent_proposals SET created_at = clock_timestamp() - interval '61 minutes' WHERE id = $1`,
      [firstBatch[0]!.id],
    );
    const afterWindow = await createAgentProposal(harness.pool, {
      agentKeyId: key,
      agentName: 'Limit Agent',
      cloudTargetId: dev.cloudTargetId,
      environmentId: dev.environmentId,
      serviceName: 'svc-0',
      settings: { step: 'after-window' },
    });
    expect(afterWindow.status).toBe('waiting');

    // Clean up waiting proposals for both keys via key revocation helper.
    expect(await dismissWaitingAgentProposalsForKey(harness.pool, { agentKeyId: key })).toHaveLength(5);
    expect(await dismissWaitingAgentProposalsForKey(harness.pool, { agentKeyId: otherKey })).toHaveLength(1);
  });

  it('dismissWaitingAgentProposalsForKey dismisses only waiting proposals for that key across environments', async () => {
    const dev = projectA.environments.dev!;
    const staging = projectA.environments.staging!;
    const revokedKey = `key-revoke-${randomUUID()}`;
    const keptKey = `key-keep-${randomUUID()}`;

    const w1 = await createAgentProposal(harness.pool, {
      agentKeyId: revokedKey, agentName: 'Revoked', cloudTargetId: dev.cloudTargetId,
      environmentId: dev.environmentId, serviceName: 'api', settings: {},
    });
    const w2 = await createAgentProposal(harness.pool, {
      agentKeyId: revokedKey, agentName: 'Revoked', cloudTargetId: staging.cloudTargetId,
      environmentId: staging.environmentId, serviceName: 'web', settings: {},
    });
    const toWithdraw = await createAgentProposal(harness.pool, {
      agentKeyId: revokedKey, agentName: 'Revoked', cloudTargetId: dev.cloudTargetId,
      environmentId: dev.environmentId, serviceName: 'jobs', settings: {},
    });
    await withdrawAgentProposal(harness.pool, { id: toWithdraw.id, agentKeyId: revokedKey });

    const other = await createAgentProposal(harness.pool, {
      agentKeyId: keptKey, agentName: 'Kept', cloudTargetId: dev.cloudTargetId,
      environmentId: dev.environmentId, serviceName: 'api', settings: {},
    });

    const dismissed = await dismissWaitingAgentProposalsForKey(harness.pool, { agentKeyId: revokedKey });
    expect(dismissed.map(item => item.id).sort()).toEqual([w1.id, w2.id].sort());
    expect((await getAgentProposal(harness.pool, { id: w1.id }))?.status).toBe('dismissed');
    expect((await getAgentProposal(harness.pool, { id: w2.id }))?.status).toBe('dismissed');
    expect((await getAgentProposal(harness.pool, { id: toWithdraw.id }))?.status).toBe('withdrawn');
    expect((await getAgentProposal(harness.pool, { id: other.id }))?.status).toBe('waiting');

    // Second call dismisses 0.
    expect(await dismissWaitingAgentProposalsForKey(harness.pool, { agentKeyId: revokedKey })).toEqual([]);
    await dismissAgentProposal(harness.pool, { id: other.id });
  });

  it('holds replacement, 5-waiting, and 20-per-hour limits when concurrent calls race', async () => {
    const dev = projectA.environments.dev!;

    // Race 1: 6 concurrent calls for the same key+environment+service leave exactly 1 waiting and 5 replaced.
    const sameServiceKey = `key-race-same-${randomUUID()}`;
    const sameResults = await Promise.all(Array.from({ length: 6 }, (_, index) =>
      createAgentProposal(harness.pool, {
        agentKeyId: sameServiceKey,
        agentName: 'Racer',
        cloudTargetId: dev.cloudTargetId,
        environmentId: dev.environmentId,
        serviceName: 'race-svc',
        settings: { attempt: index },
      }),
    ));
    expect(sameResults).toHaveLength(6);
    const sameStatuses = await harness.pool.query<{ status: string; count: number }>(
      `SELECT status, count(*)::int AS count FROM agent_proposals
       WHERE organization_id = $1 AND agent_key_id = $2
       GROUP BY status ORDER BY status`,
      [DEFAULT_ORGANIZATION_ID, sameServiceKey],
    );
    expect(sameStatuses.rows).toEqual([
      { status: 'replaced', count: 5 },
      { status: 'waiting', count: 1 },
    ]);

    // Race 2: 10 concurrent calls for distinct services allow exactly 5 waiting and refuse 5 with waiting-limit error.
    const waitingRaceKey = `key-race-wait-${randomUUID()}`;
    const waitingResults = await Promise.allSettled(Array.from({ length: 10 }, (_, index) =>
      createAgentProposal(harness.pool, {
        agentKeyId: waitingRaceKey,
        agentName: 'Racer',
        cloudTargetId: dev.cloudTargetId,
        environmentId: dev.environmentId,
        serviceName: `race-distinct-${index}`,
        settings: { index },
      }),
    ));
    const waitingFulfilled = waitingResults.filter(result => result.status === 'fulfilled');
    const waitingRejected = waitingResults.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(waitingFulfilled).toHaveLength(AGENT_PROPOSAL_WAITING_LIMIT);
    expect(waitingRejected).toHaveLength(5);
    for (const rejection of waitingRejected) {
      expect(rejection.reason).toBeInstanceOf(AgentProposalWaitingLimitError);
    }
    const waitingDbCount = await harness.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM agent_proposals
       WHERE organization_id = $1 AND agent_key_id = $2 AND status = 'waiting'`,
      [DEFAULT_ORGANIZATION_ID, waitingRaceKey],
    );
    expect(waitingDbCount.rows[0]?.count).toBe(AGENT_PROPOSAL_WAITING_LIMIT);

    // Race 3: with 17 already created in the last hour, 8 concurrent calls allow exactly 3 (total 20) and refuse 5 with rate-limit error.
    const hourlyRaceKey = `key-race-hour-${randomUUID()}`;
    for (let index = 0; index < AGENT_PROPOSAL_HOURLY_LIMIT - 3; index++) {
      await createAgentProposal(harness.pool, {
        agentKeyId: hourlyRaceKey,
        agentName: 'Racer',
        cloudTargetId: dev.cloudTargetId,
        environmentId: dev.environmentId,
        serviceName: 'hourly-svc',
        settings: { seed: index },
      });
    }
    const hourlyResults = await Promise.allSettled(Array.from({ length: 8 }, (_, index) =>
      createAgentProposal(harness.pool, {
        agentKeyId: hourlyRaceKey,
        agentName: 'Racer',
        cloudTargetId: dev.cloudTargetId,
        environmentId: dev.environmentId,
        serviceName: 'hourly-svc',
        settings: { race: index },
      }),
    ));
    const hourlyFulfilled = hourlyResults.filter(result => result.status === 'fulfilled');
    const hourlyRejected = hourlyResults.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(hourlyFulfilled).toHaveLength(3);
    expect(hourlyRejected).toHaveLength(5);
    for (const rejection of hourlyRejected) {
      expect(rejection.reason).toBeInstanceOf(AgentProposalRateLimitError);
    }
    const hourlyTotal = await harness.pool.query<{ total: number; waiting: number }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE status = 'waiting')::int AS waiting
       FROM agent_proposals
       WHERE organization_id = $1 AND agent_key_id = $2`,
      [DEFAULT_ORGANIZATION_ID, hourlyRaceKey],
    );
    expect(hourlyTotal.rows[0]).toEqual({ total: AGENT_PROPOSAL_HOURLY_LIMIT, waiting: 1 });
  });

  it('keeps the kinds apart: one waiting proposal a service whatever its kind, API proposals by project, and what each became', async () => {
    const dev = projectA.environments.dev!;
    const key = `key-${randomUUID()}`;
    const base = { agentKeyId: key, agentName: 'Kinds', cloudTargetId: dev.cloudTargetId, settings: { version: 1 } };
    const inDev = { ...base, environmentId: dev.environmentId };

    const image = await createAgentProposal(harness.pool, { ...inDev, kind: 'image', serviceName: 'kinds-web' });
    expect(image).toMatchObject({ kind: 'image', environmentId: dev.environmentId, status: 'waiting', deploymentId: null, apiCorrelationId: null });
    // A deletion of the same service replaces the image: never two contradicting cards from one agent.
    const deletion = await createAgentProposal(harness.pool, { ...inDev, kind: 'delete', serviceName: 'kinds-web' });
    expect((await getAgentProposal(harness.pool, { id: image.id }))!.status).toBe('replaced');

    // An API proposal has no environment, and a service of the same name in an environment is something else.
    const api = await createAgentProposal(harness.pool, { ...base, kind: 'api', serviceName: 'run.googleapis.com' });
    expect(api).toMatchObject({ kind: 'api', environmentId: null, serviceName: 'run.googleapis.com' });
    const sameName = await createAgentProposal(harness.pool, { ...inDev, serviceName: 'run.googleapis.com' });
    const otherApi = await createAgentProposal(harness.pool, { ...base, kind: 'api', serviceName: 'redis.googleapis.com' });
    const apiAgain = await createAgentProposal(harness.pool, { ...base, kind: 'api', serviceName: 'run.googleapis.com' });
    expect((await getAgentProposal(harness.pool, { id: api.id }))!.status).toBe('replaced');
    expect((await getAgentProposal(harness.pool, { id: sameName.id }))!.status).toBe('waiting');

    // Each list holds its own: the project's APIs, the environment's services.
    expect((await listWaitingProjectAgentProposals(harness.pool, { cloudTargetId: dev.cloudTargetId })).map(item => item.id))
      .toEqual([apiAgain.id, otherApi.id]);
    expect(await listWaitingProjectAgentProposals(harness.pool, { cloudTargetId: projectB.cloudTargetId })).toEqual([]);
    expect(await listWaitingProjectAgentProposals(harness.pool, { cloudTargetId: 'not-a-uuid' })).toEqual([]);
    const listed = (await listWaitingAgentProposals(harness.pool, { environmentId: dev.environmentId })).map(item => item.id);
    expect(listed).toEqual(expect.arrayContaining([deletion.id, sameName.id]));
    expect(listed).not.toContain(apiAgain.id);

    // An environment for an API, none for a service, an unknown kind or project: refused.
    await expect(createAgentProposal(harness.pool, { ...inDev, kind: 'api', serviceName: 'run.googleapis.com' })).rejects.toThrow(InvalidAgentProposalError);
    await expect(createAgentProposal(harness.pool, { ...base, kind: 'delete', serviceName: 'kinds-web' })).rejects.toThrow(InvalidAgentProposalError);
    await expect(createAgentProposal(harness.pool, { ...inDev, kind: 'rollback' as 'api', serviceName: 'kinds-web' })).rejects.toThrow(InvalidAgentProposalError);
    await expect(createAgentProposal(harness.pool, { ...base, cloudTargetId: randomUUID(), kind: 'api', serviceName: 'run.googleapis.com' }))
      .rejects.toThrow(AgentProposalEnvironmentNotFoundError);

    // What a used proposal became: exactly one of a change, a deployment and an API request.
    const correlationId = randomUUID();
    expect(await markAgentProposalUsed(harness.pool, { id: apiAgain.id, apiCorrelationId: correlationId }))
      .toMatchObject({ status: 'used', apiCorrelationId: correlationId, changeId: null, deploymentId: null });
    await expect(markAgentProposalUsed(harness.pool, { id: otherApi.id })).rejects.toThrow(InvalidAgentProposalError);
    await expect(markAgentProposalUsed(harness.pool, { id: otherApi.id, apiCorrelationId: correlationId, changeId: randomUUID() }))
      .rejects.toThrow(InvalidAgentProposalError);
    await expect(markAgentProposalUsed(harness.pool, { id: deletion.id, deploymentId: randomUUID() })).rejects.toThrow('The deployment could not be linked to this proposal.');

    // A used image proposal survives its deployment: the link is cleared, the proposal stays used.
    const { rows: [deployment] } = await harness.pool.query<{ id: string }>(
      `WITH service AS (
         INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, compute_driver, spec, status)
         VALUES ($1, $2, 'service', 'kinds-deployed', 'cloud_run', '{}'::jsonb, 'healthy') RETURNING organization_id, environment_id, id
       )
       INSERT INTO deployments (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status)
       SELECT organization_id, environment_id, id, '{"sourceType":"image_digest"}'::jsonb, 'image', 'someone', 'queued' FROM service RETURNING id::text`,
      [DEFAULT_ORGANIZATION_ID, dev.environmentId]);
    const deployed = await createAgentProposal(harness.pool, { ...inDev, kind: 'image', serviceName: 'kinds-deployed' });
    expect(await markAgentProposalUsed(harness.pool, { id: deployed.id, deploymentId: deployment!.id }))
      .toMatchObject({ status: 'used', deploymentId: deployment!.id, changeId: null });
    await harness.pool.query('DELETE FROM deployments WHERE id = $1', [deployment!.id]);
    expect(await getAgentProposal(harness.pool, { id: deployed.id })).toMatchObject({ status: 'used', deploymentId: null });
  });

  it('leaves managed_resources, structural_changes, operations, and worker leases completely untouched', async () => {
    const isolated = await seedProjectWithEnvironments(harness, 'agent-prop-inert', ['prod-like']);
    const env = isolated.environments['prod-like']!;
    const key = `key-inert-${randomUUID()}`;

    const snapshot = async () => {
      const counts = await harness.pool.query<{
        resources: number;
        changes: number;
        leases: number;
        operations: number;
        deployments: number;
        teardowns: number;
      }>(`
        SELECT
          (SELECT count(*)::int FROM managed_resources WHERE organization_id = $1 AND environment_id = $2) AS resources,
          (SELECT count(*)::int FROM structural_changes WHERE organization_id = $1 AND environment_id = $2) AS changes,
          (SELECT count(*)::int FROM structural_changes WHERE organization_id = $1 AND environment_id = $2
            AND (worker_lease_token IS NOT NULL OR worker_lease_expires_at IS NOT NULL)) AS leases,
          (SELECT count(*)::int FROM operations WHERE organization_id = $1 AND environment_id = $2) AS operations,
          (SELECT count(*)::int FROM deployments WHERE organization_id = $1 AND environment_id = $2) AS deployments,
          (SELECT count(*)::int FROM environment_teardowns WHERE organization_id = $1 AND environment_id = $2) AS teardowns
      `, [DEFAULT_ORGANIZATION_ID, env.environmentId]);
      return counts.rows[0];
    };

    const before = await snapshot();
    expect(before).toEqual({ resources: 0, changes: 0, leases: 0, operations: 0, deployments: 0, teardowns: 0 });

    const first = await createAgentProposal(harness.pool, {
      agentKeyId: key,
      agentName: 'Inert Agent',
      cloudTargetId: env.cloudTargetId,
      environmentId: env.environmentId,
      serviceName: 'checkout',
      settings: { name: 'checkout', port: 8080, cpuPreset: '2' },
      note: 'Proposed service',
    });
    const second = await createAgentProposal(harness.pool, {
      agentKeyId: key,
      agentName: 'Inert Agent',
      cloudTargetId: env.cloudTargetId,
      environmentId: env.environmentId,
      serviceName: 'checkout',
      settings: { name: 'checkout', port: 9090, cpuPreset: '4' },
      note: 'Updated proposal',
    });
    await withdrawAgentProposal(harness.pool, { id: second.id, agentKeyId: key });
    const third = await createAgentProposal(harness.pool, {
      agentKeyId: key,
      agentName: 'Inert Agent',
      cloudTargetId: env.cloudTargetId,
      environmentId: env.environmentId,
      serviceName: 'checkout',
      settings: { name: 'checkout', port: 8080 },
    });
    await dismissAgentProposal(harness.pool, { id: third.id });

    expect(first.id).not.toBe(second.id);
    expect(await snapshot()).toEqual(before);
  });

  it('cascades on environment deletion and clears change_id without blocking when a structural change is deleted', async () => {
    const temp = await seedProjectWithEnvironments(harness, 'agent-prop-cascade', ['ephemeral']);
    const env = temp.environments.ephemeral!;
    const key = `key-cascade-${randomUUID()}`;

    const waiting = await createAgentProposal(harness.pool, {
      agentKeyId: key,
      agentName: 'Cascade Agent',
      cloudTargetId: env.cloudTargetId,
      environmentId: env.environmentId,
      serviceName: 'svc-waiting',
      settings: { port: 8080 },
    });
    const toUse = await createAgentProposal(harness.pool, {
      agentKeyId: key,
      agentName: 'Cascade Agent',
      cloudTargetId: env.cloudTargetId,
      environmentId: env.environmentId,
      serviceName: 'svc-used',
      settings: { port: 8080 },
    });
    const changeId = await seedChange(harness.pool, env.environmentId, 'svc-used');
    await markAgentProposalUsed(harness.pool, { id: toUse.id, changeId });

    // Deleting the structural change (as environment teardown does) clears change_id instead of failing.
    await harness.pool.query(
      'DELETE FROM structural_changes WHERE organization_id = $1 AND id = $2',
      [DEFAULT_ORGANIZATION_ID, changeId],
    );
    const afterChangeDelete = await getAgentProposal(harness.pool, { id: toUse.id });
    expect(afterChangeDelete).toMatchObject({ id: toUse.id, status: 'used', changeId: null });

    // Deleting the environment removes every proposal left in it.
    await harness.pool.query(
      'DELETE FROM environments WHERE organization_id = $1 AND id = $2',
      [DEFAULT_ORGANIZATION_ID, env.environmentId],
    );
    expect(await getAgentProposal(harness.pool, { id: waiting.id })).toBeNull();
    expect(await getAgentProposal(harness.pool, { id: toUse.id })).toBeNull();
    const leftover = await harness.pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM agent_proposals WHERE organization_id = $1 AND environment_id = $2',
      [DEFAULT_ORGANIZATION_ID, env.environmentId],
    );
    expect(leftover.rows[0]?.count).toBe(0);
  });
});
