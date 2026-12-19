/**
 * The model behind the one inspector: Operations, Deployments and activity entries map to the same
 * view (title, who/when, shared status vocabulary, failure cause + next step, links, technical
 * details), and unknown records map to a "not found" state.
 */
import { describe, expect, it } from 'vitest';
import type { AuditLogEntry, Deployment, OperationRecord } from '../packages/core/src';
import { activityEventFromEntries } from '../apps/web/src/lib/activity';
import { describeFailure } from '../apps/web/src/lib/failure-causes';
import {
  activityView, deploymentInspectHref, deploymentView, inspectorNotFound, operationInspectHref, operationView,
  statusFromEventOutcome, statusFromOperation,
} from '../apps/web/src/lib/inspector-model';

const CT = '11111111-1111-4111-8111-111111111111';
const ENV = '22222222-2222-4222-8222-222222222222';
const OP = '33333333-3333-4333-8333-333333333333';
const DEP = '44444444-4444-4444-8444-444444444444';
const SVC = '55555555-5555-4555-8555-555555555555';

function operation(overrides: Partial<OperationRecord> = {}): OperationRecord {
  return {
    id: OP, organizationId: 'org', operationType: 'db_restore', ownership: 'managed', resourceId: 'db-1', resourceName: 'orders-db',
    cloudTargetId: CT, applicationId: null, environmentId: ENV, targetEnvironmentName: 'production', status: 'succeeded',
    previewSummary: 'Restore backup b-1', parameters: { confirmationEnvironmentName: 'production', backupId: 'b-1' }, logs: ['started', 'done'],
    exitCode: 0, result: { restored: true }, errorMessage: null, confirmedAt: null, createdAt: '2026-12-03T10:00:00.000Z',
    completedAt: '2026-12-03T10:05:00.000Z', ...overrides,
  };
}

function deployment(overrides: Partial<Deployment> = {}): Deployment {
  return {
    id: DEP, organizationId: 'org', environmentId: ENV, managedResourceId: SVC, sourceType: 'git_cloud_build', commitSha: 'abcdef1234567',
    actor: 'dev@example.com', status: 'succeeded', revisionName: 'web-00002', active: true, buildLogs: 'built', migrationLogs: '',
    rolloutLogs: 'rolled out', errorMessage: null, createdAt: '2026-12-03T10:00:00.000Z', completedAt: '2026-12-03T10:04:00.000Z',
    mode: 'automatic', rolloutOutcome: 'promoted', ...overrides,
  };
}

function entry(overrides: Partial<AuditLogEntry> = {}): AuditLogEntry {
  return {
    id: '77', organizationId: 'org', applicationId: null, applicationName: null, environmentId: ENV, environmentName: 'production',
    cloudTargetId: CT, cloudTargetName: 'Alpha', cloudTargetProjectId: 'alpha-prod', actor: 'ops@example.com',
    action: 'bucket_object_upload', outcome: 'succeeded', details: { resourceType: 'bucket', managedResourceId: 'b-1', name: 'uploads' },
    occurredAt: '2026-12-03T10:00:00.000Z', ...overrides,
  };
}

describe('operationView', () => {
  it('maps a finished Operation: plain title, shared badge, links, and technical details', () => {
    const view = operationView(operation(), { actor: 'ops@example.com' });
    expect(view).toMatchObject({
      kind: 'operation', title: 'Restore Database orders-db', actor: 'ops@example.com', occurredAt: '2026-12-03T10:00:00.000Z',
      status: { state: 'healthy', label: 'Succeeded', tone: 'success' }, failure: null,
    });
    expect(view.links).toEqual([
      { label: 'Open orders-db', href: '/databases/managed/db-1' },
      { label: 'Environment production', href: `/projects/${CT}/environments/${ENV}` },
    ]);
    expect(view.technical.facts).toContainEqual({ label: 'Operation ID', value: OP });
    expect(view.technical.logs).toEqual([
      { label: 'Impact preview', text: 'Restore backup b-1' },
      { label: 'Execution logs', text: 'started\ndone' },
    ]);
    expect(view.technical.data.map(item => item.label)).toEqual(['Parameters', 'Result']);
  });

  it('keeps the impact preview out of Technical details while it waits for approval, and explains why', () => {
    const view = operationView(operation({ status: 'awaiting_confirmation', completedAt: null }));
    expect(view.status).toMatchObject({ state: 'needs_attention', label: 'Awaiting approval', tone: 'warning' });
    expect(view.summary).toMatch(/waits for your confirmation/);
    expect(view.technical.logs.map(item => item.label)).toEqual(['Execution logs']);
  });

  it('turns a permission error into a cause and an Access & setup link, keeping the raw message technical', () => {
    const message = "Permission 'cloudsql.instances.restoreBackup' denied on resource project alpha-prod (PERMISSION_DENIED).";
    const view = operationView(operation({ status: 'failed', errorMessage: message }));
    expect(view.status).toMatchObject({ state: 'failed', label: 'Failed', tone: 'danger' });
    expect(view.failure).toMatchObject({
      key: 'permission',
      cause: 'Your Google account is missing a permission in this Google Cloud project.',
      action: { label: 'Open Access & setup', href: `/projects/${CT}?tab=access&env=${ENV}` },
      message,
    });
    expect(view.failure?.cause).not.toContain('PERMISSION_DENIED');
    expect(view.technical.facts).toContainEqual({ label: 'Error message', value: message });
  });

  it('never shows secret-looking parameters or results', () => {
    const view = operationView(operation({
      operationType: 'external_secret_rotate', parameters: { secretValue: 's3cr3t', token: 'abc', note: 'password=hunter2' },
      result: { apiKey: 'k' },
    }));
    const json = JSON.stringify(view.technical.data);
    expect(json).not.toMatch(/s3cr3t|hunter2|"abc"|"k"/);
    expect(json).toContain('[REDACTED]');
  });

  it('links back to itself through ?inspect=', () => {
    expect(operationInspectHref(operation())).toBe(`/projects/${CT}/environments/${ENV}?tab=activity&inspect=operation:${OP}`);
  });
});

describe('deploymentView', () => {
  const context = { resource: { name: 'web', kind: 'service' as const }, cloudTargetId: CT, environmentName: 'production', resourceExists: true };

  it('maps a live Deployment with its logs and links', () => {
    const view = deploymentView(deployment(), context);
    expect(view).toMatchObject({
      kind: 'deployment', title: 'Deploy web from commit abcdef1', actor: 'dev@example.com',
      status: { state: 'live', label: 'Live' }, failure: null, nextAction: null,
    });
    expect(view.links).toEqual([
      { label: 'Open web', href: `/services/managed/${SVC}` },
      { label: 'Deployments in production', href: `/projects/${CT}/environments/${ENV}?tab=deployments` },
    ]);
    expect(view.technical.logs.map(item => item.label)).toEqual(['Build output', 'Rollout output']);
  });

  it('names a ghcr.io image as the user gave it, and the remote-repository path only as a labelled technical fact', () => {
    const digest = `sha256:${'ab12cd34ef56'.padEnd(64, '0')}`;
    const pulled = `europe-west1-docker.pkg.dev/my-project/soldeck-ghcr/acme/app@${digest}`;
    const view = deploymentView(deployment({ sourceType: 'image_digest', commitSha: '', image: pulled, imageReference: 'ghcr.io/acme/app:v1' } as Partial<Deployment>), context);
    expect(view.title).toBe('Deploy web from image ghcr.io/acme/app:v1');
    expect(view.technical.facts).toContainEqual({ label: 'Image', value: `ghcr.io/acme/app@${digest}` });
    expect(view.technical.facts).toContainEqual({ label: 'Image as requested', value: 'ghcr.io/acme/app:v1' });
    expect(view.technical.facts).toContainEqual({ label: 'Pulled through Artifact Registry as', value: pulled });
    const docker = deploymentView(deployment({ commitSha: '', image: `docker.io/library/nginx@${digest}` } as Partial<Deployment>), context);
    expect(docker.technical.facts).toContainEqual({ label: 'Image', value: `docker.io/library/nginx@${digest}` });
    expect(docker.technical.facts.map(item => item.label)).not.toContain('Pulled through Artifact Registry as');
  });

  it('shows a protected staged Deployment as Staged · not serving with a promote step', () => {
    const view = deploymentView(deployment({ mode: 'candidate', rolloutOutcome: 'staged', rolloutReason: 'protected_environment', active: false }), context);
    expect(view.status).toMatchObject({ state: 'staged', label: 'Staged · not serving', tone: 'info' });
    expect(view.status.explanation).toMatch(/0% traffic/);
    expect(view.summary).toMatch(/staged at 0% traffic\. Protected environments deploy without traffic/);
    expect(view.nextAction).toEqual({ label: 'Promote it on the Service page', href: `/services/managed/${SVC}?tab=deployments` });
  });

  it('shows a staged Deployment whose revision now serves traffic as Live, without a promote step', () => {
    const view = deploymentView(deployment({ mode: 'candidate', rolloutOutcome: 'staged', active: false }), { ...context, serving: true });
    expect(view.status).toMatchObject({ state: 'live', label: 'Live' });
    expect(view.summary).toMatch(/has since been promoted/);
    expect(view.nextAction).toBeNull();
    expect(deploymentView(deployment({ mode: 'candidate', rolloutOutcome: 'staged' }), { ...context, serving: true, superseded: true }).status.label)
      .toBe('Superseded');
  });

  it('reads Superseded, Removed and Rolled back honestly', () => {
    expect(deploymentView(deployment(), { ...context, superseded: true }).status.label).toBe('Superseded');
    const removed = deploymentView(deployment(), { ...context, resourceExists: false });
    expect(removed.status.label).toBe('Removed');
    expect(removed.links.map(link => link.label)).toEqual(['Deployments in production']);
    const removedStaged = deploymentView(deployment({ mode: 'candidate', rolloutOutcome: 'staged' }), { ...context, resourceExists: false });
    expect(removedStaged.status.label).toBe('Removed');
    expect(removedStaged.summary).toBe('The Service this deployment targeted has since been removed.');
    expect(removedStaged.nextAction).toBeNull();
    const rolledBack = deploymentView(deployment({ status: 'rolled_back' }), context);
    expect(rolledBack.status).toMatchObject({ state: 'rolled_back', label: 'Rolled back' });
    expect(rolledBack.summary).toMatch(/earlier revision/);
  });

  it('names a failed build as the cause and points at the build output', () => {
    const view = deploymentView(deployment({ status: 'failed', buildSubmitted: true, errorMessage: 'step exited with code 1', rolloutLogs: '' }), context);
    expect(view.failure).toMatchObject({ key: 'build', cause: 'The container image did not build.', action: null });
    expect(view.failure?.nextStep).toMatch(/build output under Technical details/);
  });

  it('points a revision that did not start at the service logs', () => {
    const view = deploymentView(deployment({ status: 'failed', rolloutSubmitted: true,
      errorMessage: 'The user-provided container failed to start and listen on the port defined provided by the PORT=8080 environment variable within the allocated timeout.' }), context);
    expect(view.failure).toMatchObject({ key: 'container_start', action: { label: 'Open logs', href: `/services/managed/${SVC}?tab=observability` } });
  });

  it('uses the legacy environment link without a project id', () => {
    expect(deploymentView(deployment(), {}).links).toEqual([
      { label: 'Open the Service', href: `/services/managed/${SVC}` },
      { label: 'Deployments in this environment', href: `/environments/${ENV}?tab=deployments` },
    ]);
    expect(deploymentInspectHref(deployment(), CT)).toBe(`/projects/${CT}/environments/${ENV}?tab=deployments&inspect=deployment:${DEP}`);
    expect(deploymentInspectHref(deployment())).toBe(`/environments/${ENV}?tab=deployments&inspect=deployment:${DEP}`);
  });
});

describe('activityView', () => {
  it('maps a succeeded entry with the outcome word in the shared badge and its related links', () => {
    const item = entry();
    const view = activityView(activityEventFromEntries([item]), item);
    expect(view).toMatchObject({
      kind: 'activity', actor: 'ops@example.com', occurredAt: item.occurredAt,
      status: { state: 'healthy', label: 'Succeeded', tone: 'success' }, failure: null,
    });
    // The resource link appears once, even though the entry's own links name it too.
    expect(view.links).toEqual([
      { label: 'Open uploads', href: '/buckets/managed/b-1' },
      { label: 'Project: alpha-prod', href: `/projects/${CT}` },
      { label: 'Environment: production', href: `/projects/${CT}/environments/${ENV}` },
    ]);
    expect(view.technical.data).toEqual([{ label: 'Details', value: item.details }]);
    expect(view.technical.facts).toContainEqual({ label: 'Log entry ID', value: '77' });
  });

  it('maps a failed entry about a missing bucket to Resources', () => {
    const item = entry({ outcome: 'failed', details: { resourceType: 'bucket', managedResourceId: 'b-1', errorMessage: 'The specified bucket does not exist.' } });
    const view = activityView(activityEventFromEntries([item]), item);
    expect(view.status).toMatchObject({ state: 'failed', label: 'Failed' });
    expect(view.failure).toMatchObject({
      key: 'bucket_missing',
      action: { label: 'Open Resources', href: `/projects/${CT}/environments/${ENV}?tab=resources&kind=bucket` },
    });
  });

  it('says so when the environment has been deleted', () => {
    const item = entry({ environmentName: null });
    expect(activityView(activityEventFromEntries([item]), item).summary).toMatch(/since been deleted/);
  });

  it('shows a change saved from an AI agent proposal with the change, naming the agent and the service', () => {
    const change = '66666666-6666-4666-8666-666666666666';
    const planned = entry({ id: '80', action: 'structural_plan_requested', details: { changeId: change, resourceId: SVC, resourceType: 'service', name: 'web' } });
    const used = entry({ id: '81', action: 'agent_proposal_used', occurredAt: '2026-12-03T10:00:01.000Z',
      details: { proposalId: 'p-1', changeId: change, serviceName: 'web', agentName: 'Claude Code' } });
    const event = activityEventFromEntries([used, planned]);
    expect(event).toMatchObject({ kind: 'change', title: 'Change Service', subject: 'web', category: 'infrastructure' });
    expect(activityView(event, planned).summary).toBe('Made from a proposal by AI agent Claude Code for service web.');
    // A proposal the agent left waits for the person: "Proposed" in a neutral tone, never a green "Succeeded".
    const left = entry({ id: '79', action: 'agent_proposal_left', outcome: 'succeeded', details: { proposalId: 'p-1', serviceName: 'web' } });
    expect(activityEventFromEntries([left])).toMatchObject({ statusLabel: 'Proposed', tone: 'neutral' });
    expect(activityEventFromEntries([left], { raw: true })).toMatchObject({ statusLabel: 'Proposed', tone: 'neutral' });
    expect(activityView(activityEventFromEntries([left]), left).status).toMatchObject({ label: 'Proposed', tone: 'neutral' });
    expect(activityEventFromEntries([used, planned]).statusLabel).not.toBe('Proposed');
    // An agent key entry names the agent and does not link to the project's Access tab (keys live in Settings).
    const key = entry({ id: '82', environmentId: null, environmentName: null, action: 'agent_key_created', details: { agentName: 'Claude Code' } });
    expect(activityEventFromEntries([key])).toMatchObject({ title: 'Create AI agent key', subject: 'Claude Code', category: 'access', resourceHref: null });
    // A key Soldeck set up in an agent tool itself names the tool.
    const setUp = entry({ id: '83', environmentId: null, environmentName: null, action: 'agent_key_created', details: { agentName: 'Auto', setUpIn: 'Codex CLI' } });
    expect(activityView(activityEventFromEntries([setUp]), setUp).summary).toBe('Set up in Codex CLI by Soldeck.');
  });
});

describe('statuses', () => {
  it('renders event outcomes through the shared states', () => {
    expect(statusFromEventOutcome('cancelled')).toMatchObject({ state: 'cancelled', label: 'Cancelled' });
    expect(statusFromEventOutcome('rolled_back').state).toBe('rolled_back');
    expect(statusFromEventOutcome('queued')).toMatchObject({ state: 'updating', tone: 'progress' });
    expect(statusFromEventOutcome('awaiting_confirmation')).toMatchObject({ state: 'needs_attention', tone: 'warning' });
    expect(statusFromEventOutcome('something_new').state).toBe('unknown');
    expect(statusFromOperation('running')).toMatchObject({ state: 'updating', label: 'Running' });
    expect(statusFromOperation('bogus').state).toBe('unknown');
  });
});

describe('describeFailure', () => {
  const context = { cloudTargetId: CT, environmentId: ENV, projectId: 'alpha-prod' };
  it.each([
    ['Cloud Run Admin API has not been used in project 123 before or it is disabled. SERVICE_DISABLED', 'api_disabled', `/projects/${CT}?tab=apis&env=${ENV}`],
    // Soldeck's own sentences for an API that is off (gcp-denied, billing, the Scheduler and Run reads), even with "HTTP 403" in them.
    ['Could not read the environment variables of the Cloud Run service api (HTTP 403). The Cloud Run Admin API (run.googleapis.com) is turned off in alpha-prod. Turn it on in APIs, then try again.', 'api_disabled', `/projects/${CT}?tab=apis&env=${ENV}`],
    ['The Cloud Billing API is turned off in alpha-prod.', 'api_disabled', `/projects/${CT}?tab=apis&env=${ENV}`],
    ['googleapi: Error 403: caller does not have permission, forbidden', 'permission', `/projects/${CT}?tab=access&env=${ENV}`],
    ['NoSuchBucket: The specified bucket does not exist.', 'bucket_missing', `/projects/${CT}/environments/${ENV}?tab=resources&kind=bucket`],
    ['RESOURCE_EXHAUSTED: Quota exceeded for quota metric', 'quota', 'https://console.cloud.google.com/iam-admin/quotas?project=alpha-prod'],
    ['FAILED_PRECONDITION: etag mismatch', 'conflict', null],
    ['Instance orders-db not found (404)', 'not_found', `/projects/${CT}/environments/${ENV}?tab=resources`],
    ['DEADLINE_EXCEEDED while waiting', 'timeout', null],
    ['exit status 2', 'unknown', null],
    ['', 'unknown', null],
  ])('%s → %s', (message, key, href) => {
    const result = describeFailure(message, context);
    expect(result.key).toBe(key);
    expect(result.action?.href ?? null).toBe(href);
    expect(result.cause).not.toBe('');
    expect(result.nextStep).not.toBe('');
  });

  it('offers no Soldeck link without a project', () => {
    expect(describeFailure('PERMISSION_DENIED').action).toBeNull();
  });

  // Google's wording for a project without an open billing account arrives as a 403 or a 404, which
  // used to read as a missing permission or a missing resource.
  it.each([
    'Billing account for project \'123456789\' is not found. Billing must be enabled for activation of service(s) \'run.googleapis.com\' to proceed.',
    'googleapi: Error 403: The billing account for the owning project is disabled in state closed, accountDisabled',
    'This API method requires billing to be enabled. Please enable billing on project #123456789 by visiting https://console.developers.google.com/billing/enable?project=123456789 then retry.',
    'PERMISSION_DENIED: BILLING_DISABLED: Billing is disabled for project alpha-prod.',
    'Error 403: Billing account billingAccounts/0X0X0X-0X0X0X-0X0X0X is disabled.',
  ])('reads a billing refusal as billing, not permission or a missing resource: %s', message => {
    const result = describeFailure(message, context);
    expect(result.key).toBe('billing');
    expect(result.action).toEqual({ label: 'Open Cost & Billing', href: `/projects/${CT}?tab=billing&env=${ENV}` });
    expect(result.cause).toMatch(/Billing is turned off/);
  });

  it.each([
    // Google's own answer (as an OpenTofu provider error or a raw message) and the sentences Soldeck writes for it.
    ["googleapi: Error 400: The terms of service 'cloud' for service(s) 'run.googleapis.com' must be accepted. Please visit the Developers Console to accept the terms of service (https://console.developers.google.com/terms/cloud)., failedPrecondition", 'https://console.developers.google.com/terms/cloud'],
    ["Google Cloud needs you to accept its terms once before APIs can be turned on. Open Google's terms page (https://console.developers.google.com/terms/cloud), accept them, then try again.", 'https://console.developers.google.com/terms/cloud'],
    ['This change needs run.googleapis.com turned on in p, and Google Cloud did not let your Google account turn it on. Precondition failed: UREQ_TOS_NOT_ACCEPTED', 'https://console.developers.google.com/terms/cloud'],
    ["Your Google account has not accepted the Google Cloud Terms of Service yet. Google asks for this once, on its own page: open Google's terms page (https://console.developers.google.com/terms/cloud), accept the terms, then try again.", 'https://console.developers.google.com/terms/cloud'],
  ])('reads Google\'s terms not accepted as the terms, with a button to Google\'s terms page, ahead of conflict and permission: %s', (message, href) => {
    const result = describeFailure(message, context);
    expect(result).toEqual({
      key: 'terms',
      cause: 'Your Google account has not accepted the Google Cloud terms yet. Google asks for this once, on its own page, before APIs can be turned on.',
      nextStep: "Open Google's terms page, accept them, then try again.",
      action: { label: "Open Google's terms page", href, external: true },
    });
  });

  it('a failed "Enable API" in Activity: the terms cause from the recorded sentence', () => {
    const item = entry({ action: 'gcp_api_enable', outcome: 'failed', details: {
      code: 'terms_not_accepted', serviceName: 'run.googleapis.com', termsUrl: 'https://console.developers.google.com/terms/cloud',
      errorMessage: "Google Cloud needs you to accept its terms once before APIs can be turned on. Open Google's terms page (https://console.developers.google.com/terms/cloud), accept them, then try again.",
    } });
    const view = activityView(activityEventFromEntries([item]), item);
    expect(view.failure).toMatchObject({ key: 'terms', action: { label: "Open Google's terms page", href: 'https://console.developers.google.com/terms/cloud', external: true } });
  });

  it('other terms named (maps): a neutral cause naming them, with the link from the message, never "Google Cloud terms"', () => {
    for (const message of [
      "googleapi: Error 400: The terms of service 'maps' for service(s) 'places.googleapis.com' must be accepted. Please visit the Developers Console to accept the terms of service (https://console.developers.google.com/terms/maps)., failedPrecondition",
      'Google needs you to accept its "maps" terms once before APIs can be turned on. Open Google\'s terms page (https://console.developers.google.com/terms/maps), accept them, then try again.',
    ]) {
      const cause = describeFailure(message, context);
      expect(cause.key, message).toBe('terms');
      expect(cause.cause).toBe('Your Google account has not accepted Google\'s "maps" terms yet. Google asks for this once, on its own page, before it turns on this API.');
      expect(cause.cause).not.toContain('Google Cloud');
      expect(cause.action).toMatchObject({ href: 'https://console.developers.google.com/terms/maps', external: true });
    }
  });

  it('a bare terms_not_accepted word is not Google\'s terms refusal (a database error naming a table, for one)', () => {
    expect(describeFailure('relation "terms_not_accepted" does not exist', context).key).not.toBe('terms');
  });

  it('does not read a billing permission as a billing problem', () => {
    expect(describeFailure("Permission 'billing.resourceAssociate' denied on billing account", context).key).toBe('permission');
  });

  const logs = { ...context, resourceHref: `/services/managed/${SVC}`, logsHref: `/services/managed/${SVC}?tab=observability` };

  it.each([
    "Revision 'web-00002-abc' is not ready and cannot serve traffic. The user-provided container failed to start and listen on the port defined provided by the PORT=8080 environment variable within the allocated timeout. This can happen when the container port is misconfigured or if the timeout is too short. The health check timeout can be extended.",
    'Ready condition status changed to False for Revision web-00002-abc with message: Container failed to start. Failed to start and then listen on the port defined by the PORT environment variable.',
    'Default STARTUP TCP probe failed 1 time consecutively for container "web-1" on port 8080. The instance was not started.',
  ])('reads a container that did not start as such, never as "try again": %s', message => {
    const result = describeFailure(message, logs);
    expect(result.key).toBe('container_start');
    expect(result.cause).not.toMatch(/did not respond in time/);
    expect(result.nextStep).toMatch(/Port/);
    expect(result.action).toEqual({ label: 'Open logs', href: `/services/managed/${SVC}?tab=observability` });
  });

  it.each([
    'Memory limit of 512 MiB exceeded with 530 MiB used. Consider increasing the memory limit, see https://cloud.google.com/run/docs/configuring/memory-limits',
    "Revision 'web-00003-xyz' is not ready and cannot serve traffic. Container terminated: OOMKilled.",
    'The container was terminated because it ran out of memory.',
  ])('reads an out-of-memory stop as such: %s', message => {
    const result = describeFailure(message, logs);
    expect(result.key).toBe('out_of_memory');
    expect(result.nextStep).toMatch(/Memory/);
    expect(result.action?.href).toBe(`/services/managed/${SVC}?tab=observability`);
  });

  it('classifies plain-language timeout messages as timeout', () => {
    const result = describeFailure('Soldeck stopped making the change after 90 minutes: it took too long. Check Activity and the Google Cloud Console to see what changed.', context);
    expect(result.key).toBe('timeout');
  });

  it('falls back to the service, then to no link, when there is no logs link', () => {
    const message = 'Container failed to start.';
    expect(describeFailure(message, { ...context, resourceHref: '/services/managed/x' }).action)
      .toEqual({ label: 'Open the service', href: '/services/managed/x' });
    expect(describeFailure(message, context).action).toBeNull();
  });
});

describe('inspectorNotFound', () => {
  it('names the kind without echoing the id', () => {
    expect(inspectorNotFound('operation').title).toBe('This operation was not found');
    expect(inspectorNotFound('deployment').title).toBe('This deployment was not found');
    expect(inspectorNotFound('activity').title).toBe('This activity entry was not found');
    expect(inspectorNotFound(null).title).toBe('This item was not found');
  });
});
