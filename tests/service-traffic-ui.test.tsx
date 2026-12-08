// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { ObservedCondition, ObservedServiceTrafficAllocation } from '../packages/core/src/external-resources';
import {
  RevisionConditionNotice, revisionConditionView,
} from '../apps/web/src/components/services/service-traffic-controls';

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

import { ServiceDetail } from '../apps/web/src/components/services/service-detail';
import { OverrideDialogHost } from '../apps/web/src/components/override-dialog';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetProjectAccessCache();
});

describe('ServiceDetail PR 2 Traffic Control & Recovery UI', () => {
  test('supports explicit 100% traffic split, baseline restore rollback, Send 100% here, and resume auto-promotion', async () => {
    const postCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        postCalls.push({ url, body: JSON.parse(String(init.body ?? '{}')) });
        return new Response(JSON.stringify({ ok: true, id: 'op-new', status: 'queued' }), {
          status: 202, headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/traffic-controls')) {
        return new Response(JSON.stringify({
          control: {
            projectId: 'demo-proj',
            region: 'europe-west1',
            nativeName: 'sandbox-api',
            externalWritesEnabled: false,
            externalWritesUpdatedBy: null,
            externalWritesUpdatedAt: null,
            autoPromotePaused: true,
            promotionGeneration: 2,
            pausedReason: 'Paused after rollback to sandbox-api-00001.',
            pausedAt: '2026-11-28T09:50:00.000Z',
            lastVerifiedTraffic: [{ type: 'revision', revision: 'sandbox-api-00002', percent: 100 }],
            previousTraffic: [
              { type: 'revision', revision: 'sandbox-api-00001', percent: 80 },
              { type: 'revision', revision: 'sandbox-api-00002', percent: 20 },
            ],
            lastOperationId: 'op-prev',
          },
          activeOperations: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        resourceId: 'svc-1',
        resourceType: 'service',
        nativeName: 'sandbox-api',
        region: 'europe-west1',
        ownership: 'managed',
        liveStatus: 'ready',
        observedAt: '2026-11-28T10:00:00.000Z',
        consoleUrl: 'https://console.cloud.google.com/run/detail/europe-west1/sandbox-api/metrics?project=demo-proj',
        serviceOverview: {
          etag: 'etag-live-1',
          ingress: 'INGRESS_TRAFFIC_ALL',
          authentication: { state: 'authentication_required', detail: 'IAM required.' },
          conditions: [],
          desiredTraffic: [{ type: 'revision', revision: 'sandbox-api-00002', percent: 100 }],
          effectiveTraffic: [{ type: 'revision', revision: 'sandbox-api-00002', percent: 100 }],
        },
        revisionsOrExecutions: [
          { id: 'sandbox-api-00002', label: 'sandbox-api-00002', status: 'ready', createdAt: '2026-11-28T09:30:00.000Z', trafficPercent: 100 },
          { id: 'sandbox-api-00001', label: 'sandbox-api-00001', status: 'ready', createdAt: '2026-11-28T08:30:00.000Z', trafficPercent: 0 },
        ],
        logs: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ServiceDetail
        origin="managed"
        resourceId="svc-1"
        serviceName="sandbox-api"
        region="europe-west1"
        lastKnownStatus="healthy"
        consoleUrl="https://console.cloud.google.com/run/detail/europe-west1/sandbox-api/metrics?project=demo-proj"
        provisioned={true}
        disconnected={false}
        observeBaseUrl="/api/environments/env-1/observe?resourceId=svc-1"
        target={{ id: 'tgt-1', projectId: 'demo-proj', displayName: 'Demo' }}
        environment={{ id: 'env-1', name: 'default', protectionTier: 'standard', applicationName: 'demo-proj' }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Automatic promotion paused after rollback')).toBeTruthy();
    });

    // Resume auto-promotion
    fireEvent.click(screen.getByRole('button', { name: /Resume auto-promotion/i }));
    await waitFor(() => {
      expect(postCalls.some(c => c.url.includes('/traffic-controls') && c.body.action === 'resume_auto_promotion')).toBe(true);
    });

    // Edit traffic split -> 80/20
    const editSplit = screen.getByRole('button', { name: /Edit traffic split/i });
    await waitFor(() => expect(editSplit).toHaveProperty('disabled', false));
    fireEvent.click(editSplit);
    fireEvent.change(screen.getByLabelText('Traffic percentage for sandbox-api-00002'), { target: { value: '80' } });
    fireEvent.change(screen.getByLabelText('Traffic percentage for sandbox-api-00001'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: /Apply traffic split/i }));
    await waitFor(() => {
      const call = postCalls.find(c => c.body.operationType === 'service_traffic_update');
      expect(call?.body).toMatchObject({
        operationType: 'service_traffic_update',
        ownership: 'managed',
        resourceId: 'svc-1',
        expectedEtag: 'etag-live-1',
        desiredTraffic: [
          { type: 'revision', revision: 'sandbox-api-00002', percent: 80 },
          { type: 'revision', revision: 'sandbox-api-00001', percent: 20 },
        ],
      });
    });

    // Restore previous split (shows DB migration warning)
    const restoreSplit = screen.getByRole('button', { name: /Restore previous split/i });
    await waitFor(() => expect(restoreSplit).toHaveProperty('disabled', false));
    fireEvent.click(restoreSplit);
    expect(screen.getByText(/does not reverse database schema migrations/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Confirm restore/i }));
    await waitFor(() => {
      const call = postCalls.find(c => c.body.operationType === 'service_rollback' && c.body.mode === 'restore_previous');
      expect(call?.body).toMatchObject({
        ownership: 'managed',
        resourceId: 'svc-1',
        expectedEtag: 'etag-live-1',
        expectedPreviousTraffic: [
          { type: 'revision', revision: 'sandbox-api-00001', percent: 80 },
          { type: 'revision', revision: 'sandbox-api-00002', percent: 20 },
        ],
      });
    });

    // Deployments tab -> Send 100% here on non-100% revision
    fireEvent.click(screen.getByRole('tab', { name: /Deployments/i }));
    const sendAll = screen.getByRole('button', { name: /Send 100% here/i });
    await waitFor(() => expect(sendAll).toHaveProperty('disabled', false));
    fireEvent.click(sendAll);
    fireEvent.click(screen.getByRole('button', { name: /Confirm 100% rollback/i }));
    await waitFor(() => {
      const call = postCalls.find(c => c.body.operationType === 'service_rollback' && c.body.mode === 'single_revision');
      expect(call?.body).toMatchObject({
        revisionName: 'sandbox-api-00001',
        expectedEtag: 'etag-live-1',
      });
    });
  });

  test('a service Soldeck did not create needs no switch before a traffic change, and enforces protected confirmation on protected external aliases', async () => {
    const postCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let externalWritesEnabled = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}'));
        postCalls.push({ url, body });
        if (body.action === 'set_external_writes') externalWritesEnabled = body.enabled === true;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/traffic-controls')) {
        return new Response(JSON.stringify({
          protectedEnvironmentName: 'prod',
          control: {
            projectId: 'legacy-proj',
            region: 'us-central1',
            nativeName: 'legacy-api',
            externalWritesEnabled,
            externalWritesUpdatedBy: null,
            externalWritesUpdatedAt: null,
            autoPromotePaused: false,
            promotionGeneration: 0,
            pausedReason: null,
            pausedAt: null,
            lastVerifiedTraffic: null,
            previousTraffic: null,
            lastOperationId: null,
          },
          activeOperations: [
            {
              id: 'op-await-1',
              organizationId: 'org-1',
              operationType: 'service_rollback',
              ownership: 'external',
              resourceId: 'ext-1',
              resourceName: 'legacy-api',
              cloudTargetId: 'tgt-2',
              applicationId: null,
              environmentId: 'env-prod',
              targetEnvironmentName: 'prod',
              status: 'awaiting_confirmation',
              previewSummary: 'Roll back legacy-api to legacy-api-00001 (100%).',
              parameters: {},
              logs: [],
              exitCode: null,
              result: null,
              errorMessage: null,
              confirmedAt: null,
              createdAt: '2026-11-28T09:59:00.000Z',
              completedAt: null,
              reconciliation: null,
            },
            {
              id: 'op-unknown-2',
              organizationId: 'org-1',
              operationType: 'service_traffic_update',
              ownership: 'external',
              resourceId: 'ext-1',
              resourceName: 'legacy-api',
              cloudTargetId: 'tgt-2',
              applicationId: null,
              environmentId: 'env-prod',
              targetEnvironmentName: 'prod',
              status: 'running',
              previewSummary: 'Route legacy-api to legacy-api-00002 (100%).',
              parameters: {},
              logs: [],
              exitCode: null,
              result: null,
              errorMessage: null,
              confirmedAt: '2026-11-28T09:58:00.000Z',
              createdAt: '2026-11-28T09:57:00.000Z',
              completedAt: null,
              reconciliation: {
                state: 'submission_unknown',
                nextAttemptAt: null,
                message: 'Verify live Cloud Run traffic in GCP before retrying.',
              },
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        resourceId: 'ext-1',
        resourceType: 'service',
        nativeName: 'legacy-api',
        region: 'us-central1',
        ownership: 'external',
        liveStatus: 'ready',
        observedAt: '2026-11-28T10:00:00.000Z',
        consoleUrl: 'https://console.cloud.google.com/run/detail/us-central1/legacy-api/metrics?project=legacy-proj',
        serviceOverview: {
          ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY',
          authentication: { state: 'unknown', detail: 'Missing IAM inspect permission.' },
          conditions: [],
          desiredTraffic: [],
          effectiveTraffic: [],
        },
        revisionsOrExecutions: [],
        logs: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    const service = (disconnected: boolean) => (
      <ServiceDetail
        origin="external"
        resourceId="ext-1"
        serviceName="legacy-api"
        region="us-central1"
        lastKnownStatus="ready"
        consoleUrl="https://console.cloud.google.com/run/detail/us-central1/legacy-api/metrics?project=legacy-proj"
        provisioned={true}
        disconnected={disconnected}
        observeBaseUrl="/api/external-resources/ext-1/observe"
        target={{ id: 'tgt-2', projectId: 'legacy-proj', displayName: 'Legacy' }}
      />
    );
    const { rerender } = render(service(false));

    await waitFor(() => {
      expect(screen.getByText('Asks first')).toBeTruthy();
    });
    expect(screen.getByText('Traffic submission outcome unknown')).toBeTruthy();
    expect((screen.getByRole('button', { name: /Edit traffic split/i }) as HTMLButtonElement).disabled).toBe(true);

    // Protected external alias must require exact env confirmation for both Confirm and Mark failed.
    expect((screen.getByRole('button', { name: /Confirm traffic change/i }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /Mark failed after GCP check/i }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Confirmation environment name'), { target: { value: 'prod' } });
    expect(screen.getByRole('button', { name: /Cancel traffic request/i })).toHaveProperty('disabled', false);
    // "Asks first" does not disable anything: the confirm button works without flipping the switch.
    expect(postCalls.some(c => c.body.action === 'set_external_writes')).toBe(false);
    expect(screen.getByRole('button', { name: 'Change without asking' })).toHaveProperty('disabled', false);
    const confirm = screen.getByRole('button', { name: /Confirm traffic change/i });
    await waitFor(() => expect(confirm).toHaveProperty('disabled', false));
    fireEvent.click(confirm);
    await waitFor(() => {
      expect(postCalls.some(c => c.url.includes('/op-await-1/confirm') && c.body.confirmationText === 'prod')).toBe(true);
    });

    const recheck = screen.getByRole('button', { name: /Re-check live traffic/i });
    await waitFor(() => expect(recheck).toHaveProperty('disabled', false));
    fireEvent.click(recheck);
    await waitFor(() => {
      expect(postCalls.some(c => c.body.action === 'resolve_unknown_operation' && c.body.operationId === 'op-unknown-2' && c.body.mode === 'recheck')).toBe(true);
    });

    await waitFor(() => expect(recheck).toHaveProperty('disabled', false));
    fireEvent.change(screen.getByLabelText('Abandon confirmation environment name'), { target: { value: 'prod' } });
    fireEvent.click(screen.getByRole('button', { name: /Mark failed after GCP check/i }));
    await waitFor(() => {
      expect(postCalls.some(c => c.body.action === 'resolve_unknown_operation' && c.body.operationId === 'op-unknown-2' && c.body.mode === 'mark_failed' && c.body.confirmationText === 'prod')).toBe(true);
    });
    rerender(service(true));
    const cancel = screen.getByRole('button', { name: /Cancel traffic request/i });
    await waitFor(() => expect(cancel).toHaveProperty('disabled', false));
    fireEvent.click(cancel);
    await waitFor(() => {
      expect(postCalls.some(c => c.body.action === 'cancel_pending_operation' && c.body.operationId === 'op-await-1')).toBe(true);
    });
  });
});

const revisionA = 'traffic-service-00001';
const revisionB = 'traffic-service-00002';
const revisionC = 'traffic-service-00003';
const pinned = (revision: string, percent: number, tag?: string): ObservedServiceTrafficAllocation =>
  ({ type: 'revision', revision, percent, ...(tag ? { tag } : {}) });

function renderTrafficService(origin: 'managed' | 'external' = 'managed') {
  return render(<ServiceDetail origin={origin} resourceId="traffic-service" serviceName="traffic-service"
    region="us-central1" lastKnownStatus="ready" consoleUrl="https://console.cloud.google.com"
    provisioned disconnected={false} observeBaseUrl="/api/observe"
    target={{ id: 'target', projectId: 'demo', displayName: 'Demo' }} />);
}

const NOT_CREATED_WARNING = { code: 'not_created_by_soldeck', message: "Soldeck didn't create traffic-service. This changes its traffic in Google Cloud." };

/**
 * `granted`: the permissions the Google account holds; undefined leaves the access check unanswered (unknown).
 * `asksFirst`: the service was not created by Soldeck and the user has not chosen "Change without asking",
 * so the server answers an unconfirmed change with the "Are you sure?" warning.
 */
function trafficResponses(granted?: readonly string[], asksFirst = false) {
  const initialRouting = [pinned(revisionA, 100)];
  const live = {
    etag: 'etag-a',
    routing: initialRouting,
    desired: initialRouting,
    previous: [pinned(revisionC, 100)],
    controlsAvailable: true,
    recentOperations: [] as unknown[],
  };
  const submissions: unknown[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      submissions.push(body);
      if (asksFirst && !body.confirmOverrides?.includes('not_created_by_soldeck')) {
        return Response.json({ error: `${NOT_CREATED_WARNING.message} Confirm to continue.`, code: 'confirmation_required', warnings: [NOT_CREATED_WARNING] }, { status: 409 });
      }
      return Response.json({}, { status: 202 });
    }
    if (String(input).includes('/access')) {
      if (!granted) return Response.json({ error: 'Google Cloud could not be reached.' }, { status: 502 });
      return Response.json({
        project: { cloudTargetId: 'target', projectId: 'demo', name: 'Demo' },
        access: summarizeProjectAccess('demo', granted, 'you@example.com'),
      });
    }
    if (String(input).includes('/traffic-controls')) {
      if (!live.controlsAvailable) return Response.json({ error: 'Traffic control state could not be read.' }, { status: 503 });
      return Response.json({
        control: { previousTraffic: live.previous, externalWritesEnabled: !asksFirst, autoPromotePaused: false },
        activeOperations: [],
        recentOperations: live.recentOperations,
      });
    }
    return Response.json({
      observedAt: '2026-11-28T10:00:00Z',
      revisionsOrExecutions: [revisionA, revisionB].map(id => ({ id, label: id, status: 'ready', createdAt: '2026-11-28T09:00:00Z' })),
      logs: [],
      serviceOverview: { etag: live.etag, effectiveTraffic: live.routing, desiredTraffic: live.desired, latestReadyRevision: revisionA },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { live, submissions };
}

async function availableButton(name: string) {
  const buttons = await screen.findAllByRole('button', { name });
  const button = buttons[0];
  await waitFor(() => expect(button).toHaveProperty('disabled', false));
  return button;
}

test('requires a new split review after another operator changes routing', async () => {
  const { live, submissions } = trafficResponses();
  renderTrafficService();
  fireEvent.click(await availableButton('Edit traffic split'));
  fireEvent.change(screen.getByLabelText(`Traffic percentage for ${revisionA}`), { target: { value: '60' } });
  fireEvent.change(screen.getByLabelText(`Traffic percentage for ${revisionB}`), { target: { value: '40' } });
  const apply = screen.getByRole('button', { name: 'Apply traffic split' });
  expect(apply).toHaveProperty('disabled', false);

  live.routing = [pinned(revisionA, 80), pinned(revisionB, 20)];
  fireEvent.click(await availableButton('Refresh'));
  expect(await screen.findByText('Traffic review is out of date')).toBeTruthy();
  expect(apply).toHaveProperty('disabled', true);
  expect(screen.getByText(`${revisionA} (100%)`)).toBeTruthy();
  fireEvent.click(apply);
  expect(submissions).toEqual([]);

  fireEvent.click(await availableButton('Edit traffic split'));
  expect(screen.queryByText('Traffic review is out of date')).toBeNull();
  expect(screen.getByLabelText(`Traffic percentage for ${revisionA}`)).toHaveProperty('value', '80');
  fireEvent.click(await availableButton('Apply traffic split'));
  await waitFor(() => expect(submissions).toMatchObject([{
    expectedEtag: 'etag-a', expectedTraffic: live.routing,
  }]));
});

test('invalidates a revision rollback review when the service version changes', async () => {
  const { live, submissions } = trafficResponses();
  renderTrafficService();
  await availableButton('Edit traffic split');
  fireEvent.click(screen.getByRole('tab', { name: /Deployments/i }));
  fireEvent.click(await availableButton('Send 100% here'));
  expect(screen.getByText(`${revisionA} (100%)`)).toBeTruthy();

  live.etag = 'etag-new';
  fireEvent.click(await availableButton('Refresh'));
  expect(await screen.findByText('Traffic review is out of date')).toBeTruthy();
  const confirm = screen.getByRole('button', { name: 'Confirm 100% rollback' });
  expect(confirm).toHaveProperty('disabled', true);
  fireEvent.click(confirm);
  expect(submissions).toEqual([]);
});

test('invalidates previous-split restore when only the saved map changes and renders terminal outcomes', async () => {
  const { live, submissions } = trafficResponses();
  renderTrafficService();
  fireEvent.click(await availableButton('Restore previous split'));
  expect(screen.getByText(`${revisionC} (100%)`)).toBeTruthy();

  live.previous = [pinned(revisionB, 100)];
  live.recentOperations = [{
    id: 'finished-operation',
    operationType: 'service_traffic_update',
    status: 'failed',
    createdAt: '2026-11-28T09:55:00Z',
    completedAt: '2026-11-28T09:59:00Z',
    errorMessage: 'Cloud Run rejected the reviewed routing.',
  }];
  fireEvent.click(await availableButton('Refresh'));
  expect(await screen.findByText('Traffic review is out of date')).toBeTruthy();
  expect(screen.getByText(`${revisionC} (100%)`)).toBeTruthy();
  expect(screen.getByText('Cloud Run rejected the reviewed routing.')).toBeTruthy();
  const confirm = screen.getByRole('button', { name: 'Confirm restore' });
  expect(confirm).toHaveProperty('disabled', true);
  fireEvent.click(confirm);
  expect(submissions).toEqual([]);
});

test('a service Soldeck did not create: the split is available with the switch off, asks "Are you sure?" once, then sends the answer', async () => {
  const { submissions } = trafficResponses(ALL_CHECKED_PERMISSIONS, true);
  render(<><OverrideDialogHost /><ServiceDetail origin="external" resourceId="traffic-service" serviceName="traffic-service"
    region="us-central1" lastKnownStatus="ready" consoleUrl="https://console.cloud.google.com"
    provisioned disconnected={false} observeBaseUrl="/api/observe"
    target={{ id: 'target', projectId: 'demo', displayName: 'Demo' }} /></>);
  expect(await screen.findByText('Asks first')).toBeTruthy();
  expect(screen.queryByText(/Allow traffic changes/)).toBeNull();
  // No switch has to be flipped first.
  fireEvent.click(await availableButton('Edit traffic split'));
  fireEvent.change(screen.getByLabelText(`Traffic percentage for ${revisionA}`), { target: { value: '60' } });
  fireEvent.change(screen.getByLabelText(`Traffic percentage for ${revisionB}`), { target: { value: '40' } });
  fireEvent.click(await availableButton('Apply traffic split'));

  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText('Are you sure?')).toBeTruthy();
  expect(within(dialog).getByText(NOT_CREATED_WARNING.message)).toBeTruthy();
  expect(submissions).toHaveLength(1);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Continue anyway' }));
  await waitFor(() => expect(submissions).toHaveLength(2));
  expect(submissions[0]).not.toHaveProperty('confirmOverrides');
  expect(submissions[1]).toMatchObject({ operationType: 'service_traffic_update', confirmOverrides: ['not_created_by_soldeck'] });
});

test('stale control data blocks mutations while live routing remains visible', async () => {
  const { live } = trafficResponses();
  renderTrafficService('external');
  await availableButton('Edit traffic split');
  await availableButton('Ask before each change');

  live.controlsAvailable = false;
  fireEvent.click(await availableButton('Refresh'));
  expect(await screen.findByText('Traffic controls are stale')).toBeTruthy();
  expect(screen.getByRole('meter', { name: `Effective traffic (serving now) to ${revisionA}` })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Edit traffic split' })).toHaveProperty('disabled', true);
  expect(screen.getByRole('button', { name: 'Ask before each change' })).toHaveProperty('disabled', true);

  live.controlsAvailable = true;
  fireEvent.click(await availableButton('Retry traffic controls'));
  await availableButton('Edit traffic split');
  expect(screen.queryByText('Traffic controls are stale')).toBeNull();
});

test('without run.services.update the split controls are disabled with the exact reason; the opt-in stays available', async () => {
  const { submissions } = trafficResponses(ALL_CHECKED_PERMISSIONS.filter(permission => permission !== 'run.services.update'));
  renderTrafficService('external');
  expect(await screen.findByText('Changes without asking')).toBeTruthy();
  const reason = "Your Google account doesn't have run.services.update in Demo.";
  await waitFor(() => {
    const edit = screen.getByRole('button', { name: 'Edit traffic split' });
    expect(edit).toHaveProperty('disabled', true);
    expect(edit.closest('[title]')?.getAttribute('title')).toBe(reason);
  });
  // Whether Soldeck asks first is Soldeck's own setting, not a GCP change.
  const toggle = screen.getByRole('button', { name: 'Ask before each change' });
  expect(toggle.getAttribute('aria-disabled')).not.toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Edit traffic split' }));
  expect(submissions).toEqual([]);
});

test('with the access check unanswered, the split controls stay enabled', async () => {
  trafficResponses(undefined);
  renderTrafficService('external');
  await availableButton('Edit traffic split');
  expect(screen.queryByText(/Your Google account doesn't have/)).toBeNull();
});

describe('revision condition notice', () => {
  const retired: ObservedCondition = { type: 'Active', state: 'CONDITION_FAILED', reason: 'Retired', message: 'Revision retired.' };
  const retiredMessageOnly: ObservedCondition = { type: 'Active', state: 'CONDITION_FAILED', message: 'Revision retired.' };
  const ready: ObservedCondition = { type: 'Ready', state: 'CONDITION_SUCCEEDED' };

  test('shows a retired revision at 0% traffic as neutral, not as a failed condition', () => {
    for (const condition of [retired, retiredMessageOnly]) {
      expect(revisionConditionView([ready, condition], 0)).toEqual({ failures: [], notServing: true });
    }
    render(<RevisionConditionNotice conditions={[ready, retired]} trafficPercent={0} />);
    expect(screen.getByText('Not serving traffic')).toBeTruthy();
    expect(screen.queryByText('Revision condition failed')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('keeps real failures as failures', () => {
    const notReady: ObservedCondition = { type: 'Ready', state: 'CONDITION_FAILED', reason: 'HealthCheckContainerError', message: 'Container failed.' };
    const unhealthy: ObservedCondition = { type: 'ContainerHealthy', state: 'False', message: 'Probe failed.' };
    expect(revisionConditionView([notReady, unhealthy, retired], 0)).toEqual({ failures: [notReady, unhealthy], notServing: true });
    render(<RevisionConditionNotice conditions={[notReady, retired]} trafficPercent={0} />);
    expect(screen.getByRole('alert').textContent).toContain('Ready (HealthCheckContainerError): Container failed.');
    expect(screen.getByRole('alert').textContent).not.toContain('Revision retired');
    expect(screen.queryByText('Not serving traffic')).toBeNull();
  });

  test('a retired revision that still receives traffic, or another Active failure, stays a failure', () => {
    expect(revisionConditionView([retired], 25).failures).toEqual([retired]);
    const otherActive: ObservedCondition = { type: 'Active', state: 'CONDITION_FAILED', reason: 'ContainerMissing', message: 'Image not found.' };
    expect(revisionConditionView([otherActive], 0)).toEqual({ failures: [otherActive], notServing: false });
  });

  test('renders nothing for a healthy revision', () => {
    const { container } = render(<RevisionConditionNotice conditions={[ready]} trafficPercent={100} />);
    expect(container.textContent).toBe('');
  });
});

